import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createApp, type App } from '../src/app';
import { start } from '../src/server';
import { parsePolicy } from '../src/core/policies';
import { runEvals, summarise, type EvalCase } from '../src/core/evals';
import type { Embedder } from '../src/claude';
import { PgStore, migrate, openDb } from '../src/db';

let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
  app = await createApp({ memory: true, llm: null });
  server = await start(app, 0);
  const addr = server.address();
  base = `http://localhost:${typeof addr === 'object' && addr ? addr.port : 0}`;
}, 60_000);
afterAll(async () => { server?.close(); await app?.db.close(); });

const post = (path: string, data: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', body: new URLSearchParams(data), redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } });

describe('PostgreSQL search', () => {
  it('loads the 8 sample policies', async () => {
    expect((await app.store.policies()).length).toBe(8);
  });
  it('finds the right section with full-text search', async () => {
    expect((await app.store.search('How long are MAR charts kept?', 4)).map(h => h.ref)).toContain('MED-6');
  });
  it('finds the right section in the top 4 for every answerable eval question', async () => {
    const { cases } = JSON.parse(readFileSync('evals/questions.json', 'utf8')) as { cases: EvalCase[] };
    const m = summarise(await runEvals(cases, { searcher: app.store, llm: null, org: 'x', k: 4 }));
    expect(m['Search: right section in the top 4 (what the AI sees)']).toBe(1);
  });
  it('replaces a policy that has the same code', async () => {
    await app.store.add(parsePolicy('# Visiting Policy\nCode: VIS\n\n## 1. Times\nVisitors are welcome between 9am and 9pm.'), 'x');
    expect((await app.store.policy('VIS'))!.sections.length).toBe(1);
    const orig = readFileSync('policies/06-visiting.md', 'utf8');
    await app.store.add(parsePolicy(orig), orig);
    expect((await app.store.policy('VIS'))!.sections.length).toBe(6);
  });
});

describe('pgvector search by meaning', () => {
  it('combines keyword and vector results when an embedder is set', async () => {
    // A stand-in embedder: puts "car" questions and the parking text close together
    const fake: Embedder = { embed: async texts => texts.map(t => /park|car/i.test(t) ? [1, 0, 0] : [0, 1, 0]) };
    const db = await openDb();
    await migrate(db, 3);
    const store = new PgStore(db, fake);
    await store.add(parsePolicy('# Parking Policy\nCode: PAR\n\n## 1. Spaces\nStaff may leave vehicles in bay C overnight.'), 'x');
    await store.add(parsePolicy('# Fire Safety Policy\nCode: FIR\n\n## 1. Alarm\nThe alarm is tested on Fridays.'), 'x');
    const hits = await store.search('Where can I leave my car?', 2);
    expect(hits[0].ref).toBe('PAR-1');          // found by meaning, though "car" isn't in the text
    expect(hits[0].coverage).toBeGreaterThan(0.9);
    await db.close();
  });
});

describe('web app', () => {
  it('shows the ask page', async () => {
    const res = await fetch(base + '/');
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/Your question/);
  });
  it('answers a question with a quote and logs it', async () => {
    const html = await (await post('/ask', { q: 'How long are MAR charts kept?' })).text();
    expect(html).toMatch(/Answered from the policies/);
    expect(html).toMatch(/MED-6/);
    const { totals } = await app.store.stats();
    expect(totals.total).toBeGreaterThan(0);
  });
  it('says when something is not covered, and lists it as a gap on the Data page', async () => {
    expect(await (await post('/ask', { q: 'What is the wifi password?' })).text()).toMatch(/Not covered by the policies/);
    expect(await (await fetch(base + '/data')).text()).toMatch(/wifi password/);
  });
  it('escapes HTML in questions', async () => {
    const html = await (await post('/ask', { q: '<img src=x onerror=alert(1)> MAR charts' })).text();
    expect(html).not.toMatch(/<img src=x/);
  });
  it('rejects form posts from other websites', async () => {
    expect((await post('/ask', { q: 'x' }, { origin: 'https://evil.example' })).status).toBe(403);
  });
  it('adds a new policy that can then be asked about', async () => {
    const res = await post('/upload', { text: '# Lone Working Policy\n\n## 1. Night checks\nStaff working alone at night must phone the on-call manager every 2 hours.' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/\/policies\/LON/);
    expect(await (await post('/ask', { q: 'How often do I phone the on-call manager when working alone at night?' })).text()).toMatch(/LON-1/);
  });
  it('records feedback', async () => {
    const res = await post('/feedback', { id: '1', v: 'up' });
    expect(res.status).toBe(303);
    expect((await app.store.stats()).totals.up).toBe(1);
  });
});
