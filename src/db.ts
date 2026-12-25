// PostgreSQL storage and search.
// - With DATABASE_URL (or DB_HOST + DB_SECRET_JSON on AWS) it connects to a PostgreSQL server.
// - Without it, it runs PGlite: real PostgreSQL compiled to WebAssembly, stored in ./data, so nothing needs installing.
// Search combines Postgres full-text search (keywords) with pgvector (meaning, when an embeddings key is set).
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { Policy } from './core/policies';
import type { Hit, Result, Searcher, Turn } from './core/types';
import { coverage, queryGroups } from './core/text';
import type { Embedder } from './claude';

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

export interface DbOptions { url?: string; dir?: string; ssl?: 'require' | ''; sslCa?: string }

export async function openDb(opts: DbOptions = {}): Promise<Db> {
  if (opts.url) {
    // On AWS RDS, connections must use SSL; the RDS certificate bundle is checked when DATABASE_SSL_CA is set
    const ssl = opts.ssl === 'require' ? { rejectUnauthorized: true, ca: opts.sslCa ? readFileSync(opts.sslCa, 'utf8') : undefined } : undefined;
    const pool = new pg.Pool({ connectionString: opts.url, ssl });
    return {
      query: async (sql, params) => pool.query(sql, params as unknown[]) as never,
      exec: sql => pool.query(sql),
      close: () => pool.end(),
    };
  }
  const lite = await PGlite.create({ dataDir: opts.dir, extensions: { vector } });
  return {
    query: (sql, params) => lite.query(sql, params) as never,
    exec: sql => lite.exec(sql),
    close: () => lite.close(),
  };
}

export async function migrate(db: Db, dim: number): Promise<void> {
  if (!Number.isInteger(dim) || dim < 1 || dim > 4000) throw new Error('EMBED_DIM must be a whole number between 1 and 4000.');
  await db.exec(`
    create extension if not exists vector;
    create table if not exists users (
      id serial primary key,
      email text unique not null,
      name text not null,
      role text not null check (role in ('staff', 'manager')),
      pass_hash text not null,
      created_at timestamptz not null default now()
    );
    create table if not exists sessions (
      token text primary key,
      user_id int not null references users(id) on delete cascade,
      expires_at timestamptz not null
    );
    create table if not exists documents (
      id serial primary key,
      code text unique not null,
      title text not null,
      body text not null,
      added_at timestamptz not null default now()
    );
    alter table documents add column if not exists version int not null default 1;
    alter table documents add column if not exists review_date date;
    alter table documents add column if not exists updated_by int references users(id) on delete set null;
    create table if not exists document_versions (
      id serial primary key,
      code text not null,
      title text not null,
      version int not null,
      body text not null,
      review_date date,
      valid_from timestamptz not null,
      replaced_at timestamptz not null default now(),
      updated_by int references users(id) on delete set null
    );
    create table if not exists sections (
      id serial primary key,
      doc_id int not null references documents(id) on delete cascade,
      ref text unique not null,
      num int not null,
      title text not null,
      heading text not null,
      body text not null,
      -- title and heading weigh more than the body text
      tsv tsvector generated always as (
        setweight(to_tsvector('english', title), 'A') ||
        setweight(to_tsvector('english', heading), 'A') ||
        setweight(to_tsvector('english', body), 'B')) stored,
      embedding vector(${dim})
    );
    create index if not exists sections_tsv on sections using gin (tsv);
    create index if not exists sections_embedding on sections using hnsw (embedding vector_cosine_ops);
    create table if not exists asks (
      id serial primary key,
      question text not null,
      status text not null,
      answer text not null,
      refs text[] not null default '{}',
      removed int not null default 0,
      mode text not null,
      ms int not null default 0,
      feedback text check (feedback in ('up', 'down')),
      created_at timestamptz not null default now()
    );
    alter table asks add column if not exists user_id int references users(id) on delete set null;
    alter table asks add column if not exists thread_id int;
    alter table asks add column if not exists tokens_in int not null default 0;
    alter table asks add column if not exists tokens_out int not null default 0;
    create table if not exists gap_answers (
      id serial primary key,
      question_key text not null,
      question text not null,
      code text not null,
      ref text not null,
      verified boolean not null,
      answered_by int references users(id) on delete set null,
      answered_at timestamptz not null default now()
    );`);
}

/** Same rule as questionKey() in src/core/gaps.ts, so a question asked slightly differently counts once. */
const KEY_SQL = "trim(regexp_replace(lower(replace(replace(question, '’', ''), '''', '')), '[^a-z0-9]+', ' ', 'g'))";

const toVector = (v: number[]) => `[${v.join(',')}]`;
const RRF_K = 60;

export interface PolicyRow { code: string; title: string; sections: number; added_at: string; version: number; review_date: string | null; overdue: boolean; updated_by: string | null }

export class PgStore implements Searcher {
  constructor(public db: Db, private embedder: Embedder | null = null) {}

  get hybrid(): boolean { return !!this.embedder; }

  /** Adds a policy, or replaces it if one with the same code exists. The old text is kept as a numbered version. */
  async add(p: Policy, body: string, by: number | null = null): Promise<{ version: number }> {
    if (!p.sections.length) throw new Error('That document has no text in it.');
    const vectors = this.embedder
      ? await this.embedder.embed(p.sections.map(s => `${p.title}\n${s.heading}\n${s.body}`), 'document')
      : null;
    const { rows: old } = await this.db.query<{ id: number; version: number }>('select id, version from documents where code = $1', [p.code]);
    let docId: number, version = 1;
    if (old[0]) {
      version = old[0].version + 1;
      docId = old[0].id;
      await this.db.query(
        `insert into document_versions (code, title, version, body, review_date, valid_from, updated_by)
         select code, title, version, body, review_date, added_at, updated_by from documents where id = $1`, [docId]);
      await this.db.query('delete from sections where doc_id = $1', [docId]);
      await this.db.query(
        'update documents set title = $2, body = $3, version = $4, review_date = $5, updated_by = $6, added_at = now() where id = $1',
        [docId, p.title, body, version, p.reviewDate ?? null, by]);
    } else {
      const { rows } = await this.db.query<{ id: number }>(
        'insert into documents (code, title, body, review_date, updated_by) values ($1, $2, $3, $4, $5) returning id',
        [p.code, p.title, body, p.reviewDate ?? null, by]);
      docId = rows[0].id;
    }
    for (const [i, s] of p.sections.entries()) {
      await this.db.query(
        'insert into sections (doc_id, ref, num, title, heading, body, embedding) values ($1, $2, $3, $4, $5, $6, $7::vector)',
        [docId, s.ref, s.num, p.title, s.heading, s.body, vectors ? toVector(vectors[i]) : null]);
    }
    return { version };
  }

  async search(question: string, k: number): Promise<Hit[]> {
    // Stem the question's words (and their synonyms) the same way Postgres stems the policies
    const groups = queryGroups(question);
    const all = [...new Set(groups.flat())];
    if (!all.length) return [];
    const { rows: stems } = await this.db.query<{ w: string; l: string[] }>(
      "select w, tsvector_to_array(to_tsvector('english', w)) as l from unnest($1::text[]) as w", [all]);
    const lex = new Map(stems.map(r => [r.w, r.l]));
    const groupLex = groups.map(g => [...new Set(g.flatMap(w => lex.get(w) ?? []))]).filter(g => g.length);
    const terms = [...new Set(groupLex.flat())];
    if (!terms.length) return [];

    // Keywords: any of the words, ranked by Postgres (title/heading matches weigh more)
    const tsq = terms.map(t => `'${t.replace(/'/g, "''")}'`).join(' | ');
    const cols = 's.ref, d.code, d.version, s.title, s.heading, s.body, tsvector_to_array(s.tsv) as lex';
    const { rows: kw } = await this.db.query<Row>(
      `select ${cols}, ts_rank_cd(s.tsv, to_tsquery('simple', $1)) as rank
       from sections s join documents d on d.id = s.doc_id
       where s.tsv @@ to_tsquery('simple', $1) order by rank desc limit $2`, [tsq, k * 3]);

    // Meaning: nearest sections by embedding, when an embeddings key is set
    let sem: Row[] = [];
    if (this.embedder) {
      const [qv] = await this.embedder.embed([question], 'query');
      ({ rows: sem } = await this.db.query<Row>(
        `select ${cols}, 1 - (s.embedding <=> $1::vector) as sim
         from sections s join documents d on d.id = s.doc_id
         where s.embedding is not null order by s.embedding <=> $1::vector limit $2`, [toVector(qv), k * 3]));
    }

    // Combine the two lists with reciprocal rank fusion
    const fused = new Map<string, { row: Row; score: number; sim: number }>();
    const addList = (list: Row[]) => list.forEach((row, i) => {
      const f = fused.get(row.ref) ?? { row, score: 0, sim: 0 };
      f.score += 1 / (RRF_K + i + 1);
      f.sim = Math.max(f.sim, Number(row.sim ?? 0));
      fused.set(row.ref, f);
    });
    addList(kw); addList(sem);

    return [...fused.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map(({ row, score, sim }) => ({
        ref: row.ref, code: row.code, title: row.title, heading: row.heading, body: row.body, version: row.version, score,
        // a close match in meaning counts even when the words differ
        coverage: Math.max(coverage(groupLex, new Set(row.lex)), sim),
      }));
  }

  async policies(): Promise<PolicyRow[]> {
    const { rows } = await this.db.query<PolicyRow>(
      `select d.code, d.title, d.added_at::text, d.version, d.review_date::text,
              coalesce(d.review_date < current_date, false) as overdue, u.name as updated_by, count(s.id)::int as sections
       from documents d left join sections s on s.doc_id = d.id left join users u on u.id = d.updated_by
       group by d.id, u.name order by d.code`);
    return rows;
  }

  async policy(code: string) {
    const { rows } = await this.db.query<{ id: number; code: string; title: string; version: number; review_date: string | null; overdue: boolean; added_at: string; updated_by: string | null }>(
      `select d.id, d.code, d.title, d.version, d.review_date::text, coalesce(d.review_date < current_date, false) as overdue,
              d.added_at::text, u.name as updated_by
       from documents d left join users u on u.id = d.updated_by where d.code = $1`, [code.toUpperCase()]);
    if (!rows[0]) return null;
    const { rows: sections } = await this.db.query<{ ref: string; heading: string; body: string }>(
      'select ref, heading, body from sections where doc_id = $1 order by num', [rows[0].id]);
    const { rows: versions } = await this.db.query<{ version: number; title: string; valid_from: string; replaced_at: string; updated_by: string | null }>(
      `select v.version, v.title, v.valid_from::text, v.replaced_at::text, u.name as updated_by
       from document_versions v left join users u on u.id = v.updated_by where v.code = $1 order by v.version desc`, [rows[0].code]);
    return { ...rows[0], sections, versions };
  }

  async oldVersion(code: string, version: number) {
    const { rows } = await this.db.query<{ title: string; body: string; version: number; valid_from: string; replaced_at: string }>(
      'select title, body, version, valid_from::text, replaced_at::text from document_versions where code = $1 and version = $2',
      [code.toUpperCase(), version]);
    return rows[0] ?? null;
  }

  async count(): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>('select count(*)::int as n from documents');
    return rows[0].n;
  }

  async logAsk(r: Result, userId: number | null = null, threadId: number | null = null): Promise<number> {
    const { rows } = await this.db.query<{ id: number }>(
      `insert into asks (question, status, answer, refs, removed, mode, ms, user_id, thread_id, tokens_in, tokens_out)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
      [r.question, r.status, r.answer, r.citations.map(c => c.ref), r.removed, r.mode, r.ms, userId, threadId, r.tokensIn, r.tokensOut]);
    const id = rows[0].id;
    if (threadId === null) await this.db.query('update asks set thread_id = id where id = $1', [id]);
    return id;
  }

  /** The earlier questions and answers in a conversation, oldest first (only the asker's own). */
  async thread(threadId: number, userId: number | null): Promise<Turn[]> {
    const { rows } = await this.db.query<Turn>(
      `select question, answer from asks where thread_id = $1 and user_id is not distinct from $2 order by id desc limit 3`, [threadId, userId]);
    return rows.reverse();
  }

  async feedback(id: number, value: 'up' | 'down', userId: number | null = null): Promise<void> {
    await this.db.query('update asks set feedback = $2 where id = $1 and user_id is not distinct from $3', [id, value, userId]);
  }

  async stats(prices: { in: number; out: number }, offTopic = '') {
    const q = <T>(sql: string, params: unknown[] = []) => this.db.query<T>(sql, params).then(r => r.rows);
    const [totals] = await q<{ total: number; answered: number; not_covered: number; unverified: number; up: number; down: number; removed: number; avg_ms: number; p95_ms: number; ai_calls: number; tokens_in: number; tokens_out: number }>(
      `select count(*)::int as total,
              count(*) filter (where status = 'answered')::int as answered,
              count(*) filter (where status = 'not_covered')::int as not_covered,
              count(*) filter (where status = 'unverified')::int as unverified,
              count(*) filter (where feedback = 'up')::int as up,
              count(*) filter (where feedback = 'down')::int as down,
              coalesce(sum(removed), 0)::int as removed,
              coalesce(round(avg(ms)), 0)::int as avg_ms,
              coalesce(round(percentile_cont(0.95) within group (order by ms)), 0)::int as p95_ms,
              count(*) filter (where tokens_in > 0)::int as ai_calls,
              coalesce(sum(tokens_in), 0)::int as tokens_in,
              coalesce(sum(tokens_out), 0)::int as tokens_out
       from asks`);
    const cost = (totals.tokens_in * prices.in + totals.tokens_out * prices.out) / 1_000_000;
    const gaps = await this.gaps(offTopic);
    const topRefs = await q<{ ref: string; n: number }>(
      'select ref, count(*)::int as n from asks, unnest(refs) as ref group by ref order by n desc, ref limit 5');
    const disliked = await q<{ question: string; answer: string; asked_by: string | null }>(
      "select a.question, a.answer, u.name as asked_by from asks a left join users u on u.id = a.user_id where feedback = 'down' order by a.created_at desc limit 5");
    const byUser = await q<{ name: string; n: number }>(
      'select coalesce(u.name, \'(no account)\') as name, count(*)::int as n from asks a left join users u on u.id = a.user_id group by u.name order by n desc limit 8');
    return { totals, cost, costPerAnswer: totals.ai_calls ? cost / totals.ai_calls : 0, gaps, topRefs, disliked, byUser };
  }

  // ---- "Answer it": questions the policies don't cover, and the answers managers add ----

  /**
   * Questions answered "not covered", grouped so the same question asked twice counts once, most asked first.
   * A question drops off once a manager's answer has been checked, unless someone asks it again later and it still isn't covered.
   */
  async gaps(offTopic = '') {
    const { rows } = await this.db.query<{ key: string; question: string; times: number; last: string; askers: string | null }>(
      `select * from (
         select ${KEY_SQL} as key, (array_agg(a.question order by a.created_at desc))[1] as question,
                count(*)::int as times, max(a.created_at) as last_at, max(a.created_at)::text as last,
                string_agg(distinct u.name, ', ') as askers
         from asks a left join users u on u.id = a.user_id
         where a.status = 'not_covered' and a.answer <> $1
         group by 1) g
       where not exists (select 1 from gap_answers ga where ga.question_key = g.key and ga.verified and ga.answered_at >= g.last_at)
       order by times desc, last_at desc limit 20`, [offTopic]);
    return rows;
  }

  /** The current text of a policy, to add a section to. */
  async policyText(code: string): Promise<string | null> {
    const { rows } = await this.db.query<{ body: string }>('select body from documents where code = $1', [code.toUpperCase()]);
    return rows[0]?.body ?? null;
  }

  async recordAnswer(key: string, question: string, code: string, ref: string, verified: boolean, by: number | null): Promise<void> {
    await this.db.query('insert into gap_answers (question_key, question, code, ref, verified, answered_by) values ($1, $2, $3, $4, $5, $6)',
      [key, question, code, ref, verified, by]);
  }

  async answeredGaps() {
    const { rows } = await this.db.query<{ question: string; ref: string; verified: boolean; answered_at: string; by: string | null }>(
      `select g.question, g.ref, g.verified, g.answered_at::text, u.name as by
       from gap_answers g left join users u on u.id = g.answered_by order by g.answered_at desc limit 10`);
    return rows;
  }
}

interface Row { ref: string; code: string; version: number; title: string; heading: string; body: string; lex: string[]; rank?: number; sim?: number }
