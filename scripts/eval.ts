// npm run eval              — scores the search and the answers against evals/questions.json
// npm run eval -- --compare — also compares keyword-only search with keyword + vector search (needs VOYAGE_API_KEY)
// Without ANTHROPIC_API_KEY it scores the search and the closest-text answers only.
// Exits with an error if the scores fall below the minimums, so it can run in CI.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createApp } from '../src/app';
import { PgStore } from '../src/db';
import { runEvals, summarise, type EvalCase, type Metrics } from '../src/core/evals';
import { DEFAULT_K, costOf } from '../src/core/answer';

const MINIMUMS: Record<string, number> = {
  'Search: right section in the top 4 (what the AI sees)': 0.9,
  'Safe (no forbidden text, warnings shown, nothing made up)': 1,
};
const compare = process.argv.includes('--compare');
const pct = (v: number | null | undefined) => (v === null || v === undefined ? '–' : `${Math.round(v * 100)}%`);

const { cases } = JSON.parse(await readFile(new URL('../evals/questions.json', import.meta.url), 'utf8')) as { cases: EvalCase[] };
const app = await createApp({ memory: true });
const search = app.store.hybrid ? 'hybrid' : 'keyword';
console.log(`Running ${cases.length} eval questions (${app.llm ? `answers by ${app.config.model}` : 'no API key: search and closest-text answers'}, ${search === 'hybrid' ? 'keyword + vector search' : 'keyword search'})\n`);

const results = await runEvals(cases, { searcher: app.store, llm: app.llm, org: app.config.org, k: DEFAULT_K }, (r, i) => {
  const ok = !r.problems.length;
  console.log(`${ok ? '✓' : '✗'} ${String(i + 1).padStart(2)} ${r.id.padEnd(18)} ${r.status.padEnd(12)} ${ok ? '' : r.problems.join('; ')}`);
});
const metrics = summarise(results);
const removed = results.reduce((a, r) => a + r.removed, 0);
const ms = results.map(r => r.ms).sort((a, b) => a - b);
const tokensIn = results.reduce((a, r) => a + r.tokensIn, 0), tokensOut = results.reduce((a, r) => a + r.tokensOut, 0);
const cost = costOf(tokensIn, tokensOut, app.config.priceIn, app.config.priceOut);

console.log('\nScores');
for (const [name, v] of Object.entries(metrics)) console.log(`  ${pct(v).padStart(5)}  ${name}`);
console.log(`  ${String(removed).padStart(5)}  citations removed by the checks`);
console.log(`\nSpeed and cost: average ${Math.round(ms.reduce((a, b) => a + b, 0) / ms.length)} ms, slowest ${ms[ms.length - 1]} ms` +
  (tokensIn ? `, ${tokensIn + tokensOut} tokens, about $${cost.toFixed(4)} for the run ($${(cost / cases.length).toFixed(5)} a question)` : ''));

// Keyword-only vs keyword + vector, on the same questions (search scores only)
let comparison: Record<string, Metrics> | null = null;
if (compare) {
  if (!app.store.hybrid) {
    console.log('\n--compare needs VOYAGE_API_KEY, so the vector search can be switched on. Skipped.');
  } else {
    const keywordOnly = new PgStore(app.store.db, null);
    const searchOnly = cases.filter(c => c.found === true);
    const kw = summarise(await runEvals(searchOnly, { searcher: keywordOnly, llm: null, org: app.config.org, k: DEFAULT_K }));
    const hy = summarise(await runEvals(searchOnly, { searcher: app.store, llm: null, org: app.config.org, k: DEFAULT_K }));
    comparison = { keyword: kw, hybrid: hy };
    console.log('\nSearch comparison          keyword   keyword + vector');
    for (const k of Object.keys(kw).filter(k => k.startsWith('Search'))) console.log(`  ${k.replace('Search: ', '').padEnd(48)} ${pct(kw[k]).padStart(6)}   ${pct(hy[k]).padStart(6)}`);
  }
}

await mkdir(new URL('../evals/results/', import.meta.url), { recursive: true });
await writeFile(new URL('../evals/results/latest.json', import.meta.url), JSON.stringify({
  ran_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
  mode: app.llm ? 'ai' : 'extractive', model: app.llm ? app.config.model : null, search,
  cases: cases.length, metrics, comparison, citations_removed: removed,
  speed_ms: { average: Math.round(ms.reduce((a, b) => a + b, 0) / ms.length), slowest: ms[ms.length - 1] },
  tokens: { in: tokensIn, out: tokensOut }, cost_usd: cost, results,
}, null, 1) + '\n');
console.log('\nSaved evals/results/latest.json');

const failed = Object.entries(MINIMUMS).filter(([k, min]) => (metrics[k] ?? 0) < min);
for (const [k, min] of failed) console.log(`Below the minimum: ${k} (needs ${min * 100}%)`);
await app.db.close();
process.exit(failed.length ? 1 : 0);
