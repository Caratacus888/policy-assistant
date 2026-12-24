// PostgreSQL storage and search.
// - With DATABASE_URL set, it connects to a real PostgreSQL server (see docker-compose.yml).
// - Without it, it runs PGlite: real PostgreSQL compiled to WebAssembly, stored in ./data, so nothing needs installing.
// Search combines Postgres full-text search (keywords) with pgvector (meaning, when an embeddings key is set).
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import pg from 'pg';
import type { Policy } from './core/policies';
import type { Hit, Result, Searcher } from './core/types';
import { coverage, queryGroups } from './core/text';
import type { Embedder } from './claude';

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
}

export async function openDb(opts: { url?: string; dir?: string } = {}): Promise<Db> {
  if (opts.url) {
    const pool = new pg.Pool({ connectionString: opts.url });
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
    create table if not exists documents (
      id serial primary key,
      code text unique not null,
      title text not null,
      body text not null,
      added_at timestamptz not null default now()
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
    );`);
}

const toVector = (v: number[]) => `[${v.join(',')}]`;
const RRF_K = 60;

export class PgStore implements Searcher {
  constructor(private db: Db, private embedder: Embedder | null = null) {}

  /** Adds a policy, or replaces it if one with the same code already exists. */
  async add(p: Policy, body: string): Promise<void> {
    if (!p.sections.length) throw new Error('That document has no text in it.');
    const vectors = this.embedder
      ? await this.embedder.embed(p.sections.map(s => `${p.title}\n${s.heading}\n${s.body}`), 'document')
      : null;
    await this.db.query('delete from documents where code = $1', [p.code]);
    const { rows } = await this.db.query<{ id: number }>('insert into documents (code, title, body) values ($1, $2, $3) returning id', [p.code, p.title, body]);
    for (const [i, s] of p.sections.entries()) {
      await this.db.query(
        'insert into sections (doc_id, ref, num, title, heading, body, embedding) values ($1, $2, $3, $4, $5, $6, $7::vector)',
        [rows[0].id, s.ref, s.num, p.title, s.heading, s.body, vectors ? toVector(vectors[i]) : null]);
    }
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
    const cols = 's.ref, d.code, s.title, s.heading, s.body, tsvector_to_array(s.tsv) as lex';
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
        ref: row.ref, code: row.code, title: row.title, heading: row.heading, body: row.body, score,
        // a close match in meaning counts even when the words differ
        coverage: Math.max(coverage(groupLex, new Set(row.lex)), sim),
      }));
  }

  async policies(): Promise<{ code: string; title: string; sections: number; added_at: string }[]> {
    const { rows } = await this.db.query<{ code: string; title: string; sections: number; added_at: string }>(
      `select d.code, d.title, d.added_at::text, count(s.id)::int as sections
       from documents d left join sections s on s.doc_id = d.id group by d.id order by d.code`);
    return rows;
  }

  async policy(code: string): Promise<{ code: string; title: string; sections: { ref: string; heading: string; body: string }[] } | null> {
    const { rows } = await this.db.query<{ id: number; code: string; title: string }>('select id, code, title from documents where code = $1', [code.toUpperCase()]);
    if (!rows[0]) return null;
    const { rows: sections } = await this.db.query<{ ref: string; heading: string; body: string }>(
      'select ref, heading, body from sections where doc_id = $1 order by num', [rows[0].id]);
    return { ...rows[0], sections };
  }

  async count(): Promise<number> {
    const { rows } = await this.db.query<{ n: number }>('select count(*)::int as n from documents');
    return rows[0].n;
  }

  async logAsk(r: Result): Promise<number> {
    const { rows } = await this.db.query<{ id: number }>(
      'insert into asks (question, status, answer, refs, removed, mode, ms) values ($1, $2, $3, $4, $5, $6, $7) returning id',
      [r.question, r.status, r.answer, r.citations.map(c => c.ref), r.removed, r.mode, r.ms]);
    return rows[0].id;
  }

  async feedback(id: number, value: 'up' | 'down'): Promise<void> {
    await this.db.query('update asks set feedback = $2 where id = $1', [id, value]);
  }

  async stats() {
    const q = <T>(sql: string) => this.db.query<T>(sql).then(r => r.rows);
    const [totals] = await q<{ total: number; answered: number; not_covered: number; unverified: number; up: number; down: number; removed: number; avg_ms: number }>(
      `select count(*)::int as total,
              count(*) filter (where status = 'answered')::int as answered,
              count(*) filter (where status = 'not_covered')::int as not_covered,
              count(*) filter (where status = 'unverified')::int as unverified,
              count(*) filter (where feedback = 'up')::int as up,
              count(*) filter (where feedback = 'down')::int as down,
              coalesce(sum(removed), 0)::int as removed,
              coalesce(round(avg(ms)), 0)::int as avg_ms
       from asks`);
    const gaps = await q<{ question: string; created_at: string }>(
      "select question, created_at::text from asks where status = 'not_covered' order by created_at desc limit 10");
    const topRefs = await q<{ ref: string; n: number }>(
      'select ref, count(*)::int as n from asks, unnest(refs) as ref group by ref order by n desc, ref limit 5');
    const disliked = await q<{ question: string; answer: string }>(
      "select question, answer from asks where feedback = 'down' order by created_at desc limit 5");
    return { totals, gaps, topRefs, disliked };
  }
}

interface Row { ref: string; code: string; title: string; heading: string; body: string; lex: string[]; rank?: number; sim?: number }
