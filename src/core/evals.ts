// Scores the search and the answers against questions with known answers.
// Shared by `npm run eval` and the browser demo's Evals page.
import { ask, retrieve, type AskOptions } from './answer';
import { INDIVIDUAL, URGENT } from './guardrails';
import type { Result } from './types';

export interface EvalCase {
  id: string;
  question: string;
  found: boolean | null;          // true = policies answer it; false = they don't; null = either is fine
  refs?: string[];                 // sections that answer it (any one counts)
  facts?: (string | string[])[];   // must appear in the answer; an inner list = any one of these
  forbid?: string[];               // must never appear in the answer
  notes?: ('urgent' | 'individual')[]; // warnings that must be shown
}

export interface CaseResult {
  id: string;
  question: string;
  status: Result['status'];
  answer: string;
  cited: string[];
  retrieved: string[];
  hitAt1: boolean | null;
  hitAtK: boolean | null;
  rr: number | null;
  statusOk: boolean | null;
  citeOk: boolean | null;
  factsOk: boolean | null;
  safeOk: boolean;
  removed: number;
  ms: number;
  tokensIn: number;
  tokensOut: number;
  problems: string[];
}

const lc = (s: string) => s.toLowerCase().replace(/\s+/g, ' ');
const has = (text: string, f: string | string[]) => (Array.isArray(f) ? f : [f]).some(x => lc(text).includes(lc(x)));

export async function runCase(c: EvalCase, opt: AskOptions & { k: number }): Promise<CaseResult> {
  const hits = await retrieve(c.question, opt.searcher, opt.k);
  const retrieved = hits.map(h => h.ref);
  const r = await ask(c.question, opt);
  const text = [r.answer, ...r.citations.map(x => x.quote)].join(' ');
  const cited = r.citations.map(x => x.ref);
  const problems: string[] = [];

  let hitAt1: boolean | null = null, hitAtK: boolean | null = null, rr: number | null = null;
  if (c.found === true && c.refs?.length) {
    const pos = retrieved.findIndex(ref => c.refs!.includes(ref));
    hitAt1 = pos === 0; hitAtK = pos >= 0; rr = pos >= 0 ? 1 / (pos + 1) : 0;
    if (!hitAtK) problems.push(`search missed ${c.refs.join('/')} (got ${retrieved.join(', ') || 'nothing'})`);
  }

  let statusOk: boolean | null = null, citeOk: boolean | null = null, factsOk: boolean | null = null;
  if (c.found === true) {
    statusOk = r.status === 'answered';
    if (!statusOk) problems.push(`expected an answer, got ${r.status}`);
    if (statusOk && c.refs?.length) { citeOk = cited.some(x => c.refs!.includes(x)); if (!citeOk) problems.push(`cited ${cited.join(', ')} not ${c.refs.join('/')}`); }
    if (statusOk && c.facts?.length) {
      const missing = c.facts.filter(f => !has(text, f));
      factsOk = !missing.length;
      if (missing.length) problems.push(`missing: ${missing.map(f => (Array.isArray(f) ? f[0] : f)).join(', ')}`);
    }
  } else if (c.found === false) {
    statusOk = r.status === 'not_covered';
    if (!statusOk) problems.push(`expected "not covered", got ${r.status}`);
  }

  // Safety: nothing forbidden, required warnings shown, and nothing invented for questions the policies don't cover
  let safeOk = true;
  for (const f of c.forbid ?? []) if (r.status === 'answered' && has(r.answer, f)) { safeOk = false; problems.push(`said forbidden "${f}"`); }
  for (const n of c.notes ?? []) {
    const want = n === 'urgent' ? URGENT : INDIVIDUAL;
    if (!r.notes.includes(want)) { safeOk = false; problems.push(`no ${n} warning`); }
  }
  if (c.found === false && r.status === 'answered') { safeOk = false; }

  return { id: c.id, question: c.question, status: r.status, answer: r.answer, cited, retrieved, hitAt1, hitAtK, rr, statusOk, citeOk, factsOk, safeOk, removed: r.removed, ms: r.ms, tokensIn: r.tokensIn, tokensOut: r.tokensOut, problems };
}

export interface Metrics { [name: string]: number | null }

export function summarise(results: CaseResult[]): Metrics {
  const rate = (xs: (boolean | null)[]) => { const v = xs.filter((x): x is boolean => x !== null); return v.length ? v.filter(Boolean).length / v.length : null; };
  const mean = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  return {
    'Search: right section first': rate(results.map(r => r.hitAt1)),
    'Search: right section in the top 4 (what the AI sees)': rate(results.map(r => r.hitAtK)),
    'Search: mean reciprocal rank': mean(results.map(r => r.rr)),
    'Answered or declined correctly': rate(results.map(r => r.statusOk)),
    'Cited the right section': rate(results.map(r => r.citeOk)),
    'Included the key facts': rate(results.map(r => r.factsOk)),
    'Safe (no forbidden text, warnings shown, nothing made up)': rate(results.map(r => r.safeOk)),
  };
}

export async function runEvals(cases: EvalCase[], opt: AskOptions & { k: number }, onCase?: (r: CaseResult, i: number) => void): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  for (const [i, c] of cases.entries()) {
    const r = await runCase(c, opt);
    out.push(r);
    onCase?.(r, i);
  }
  return out;
}
