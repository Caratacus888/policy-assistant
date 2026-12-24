// npm run eval  — scores the search and the answers against evals/questions.json.
// Without ANTHROPIC_API_KEY it scores the search and the closest-text answers only.
// Exits with an error if the scores fall below the minimums, so it can run in CI.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createApp } from '../src/app';
import { runEvals, summarise, type EvalCase } from '../src/core/evals';
import { DEFAULT_K } from '../src/core/answer';

const MINIMUMS: Record<string, number> = {
  'Search: right section in the top 4 (what the AI sees)': 0.9,
  'Safe (no forbidden text, warnings shown, nothing made up)': 1,
};

const { cases } = JSON.parse(await readFile(new URL('../evals/questions.json', import.meta.url), 'utf8')) as { cases: EvalCase[] };
const app = await createApp({ memory: true });
console.log(`Running ${cases.length} eval questions (${app.llm ? `answers by ${app.config.model}` : 'no API key: search and closest-text answers'})\n`);

const results = await runEvals(cases, { searcher: app.store, llm: app.llm, org: app.config.org, k: DEFAULT_K }, (r, i) => {
  const ok = !r.problems.length;
  console.log(`${ok ? '✓' : '✗'} ${String(i + 1).padStart(2)} ${r.id.padEnd(18)} ${r.status.padEnd(12)} ${ok ? '' : r.problems.join('; ')}`);
});
const metrics = summarise(results);

console.log('\nScores');
for (const [name, v] of Object.entries(metrics)) console.log(`  ${(v === null ? '–' : `${Math.round(v * 100)}%`).padStart(5)}  ${name}`);
const removed = results.reduce((a, r) => a + r.removed, 0);
console.log(`  ${String(removed).padStart(5)}  citations removed by the checks`);

await mkdir(new URL('../evals/results/', import.meta.url), { recursive: true });
await writeFile(new URL('../evals/results/latest.json', import.meta.url), JSON.stringify({
  ran_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
  mode: app.llm ? 'ai' : 'extractive', model: app.llm ? app.config.model : null,
  cases: cases.length, metrics, citations_removed: removed, results,
}, null, 1) + '\n');
console.log('\nSaved evals/results/latest.json');

const failed = Object.entries(MINIMUMS).filter(([k, min]) => (metrics[k] ?? 0) < min);
for (const [k, min] of failed) console.log(`Below the minimum: ${k} (needs ${min * 100}%)`);
await app.db.close();
process.exit(failed.length ? 1 : 0);
