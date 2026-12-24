// Answers one question: search the policies, ask the AI using only what was found,
// then check the AI's answer in code before anyone sees it.
import { systemPrompt, userPrompt, parseAnswer } from './prompt';
import { checkCitations, looksLikeInjection, notesFor, NOT_COVERED, OFF_TOPIC, UNVERIFIED } from './guardrails';
import { splitSentences } from './policies';
import { queryGroups, stem, coverage, words } from './text';
import type { Hit, Llm, Result, Searcher } from './types';

export interface AskOptions {
  searcher: Searcher;
  llm: Llm | null;     // null = no API key: show the best matching policy text instead
  org: string;
  k?: number;          // how many sections to give the AI
  minCoverage?: number; // below this, the question isn't treated as covered by the policies
}

export const DEFAULT_K = 4;
export const DEFAULT_MIN_COVERAGE = 0.34;

export async function ask(question: string, opt: AskOptions): Promise<Result> {
  const t0 = Date.now();
  const q = question.trim().slice(0, 1000);
  if (!q) throw new Error('Type a question first.');
  const notes = notesFor(q);
  // 0. An attempt to change the instructions is refused in code, before any search or AI call
  if (looksLikeInjection(q)) {
    return { question: q, notes, mode: opt.llm ? 'ai' : 'extractive', removed: 0, status: 'not_covered', answer: OFF_TOPIC, citations: [], sources: [], ms: Date.now() - t0 };
  }
  const hits = await retrieve(q, opt.searcher, opt.k ?? DEFAULT_K);
  const best = Math.max(0, ...hits.map(h => h.coverage));
  const base = { question: q, notes, mode: (opt.llm ? 'ai' : 'extractive') as Result['mode'], removed: 0 };
  const done = (r: Omit<Result, 'ms' | keyof typeof base> & Partial<typeof base>): Result => ({ ...base, ...r, ms: Date.now() - t0 });
  const closest = hits.filter(h => h.coverage > 0).slice(0, 2);

  // 1. Nothing relevant found: don't ask the AI at all, so it can't make something up
  if (!hits.length || best < (opt.minCoverage ?? DEFAULT_MIN_COVERAGE)) {
    return done({ status: 'not_covered', answer: NOT_COVERED, citations: [], sources: closest });
  }

  // 2. No AI: show the most relevant sentences from the best section
  if (!opt.llm) {
    const top = hits[0];
    const sentences = bestSentences(q, top.body, 2, top.heading);
    return done({
      status: 'answered', answer: sentences.join(' '),
      citations: [{ ref: top.ref, title: top.title, heading: top.heading, quote: sentences[0] }], sources: [top],
    });
  }

  // 3. Ask the AI, using only the sections found
  let reply: string;
  try {
    reply = await opt.llm.complete(systemPrompt(opt.org), userPrompt(q, hits));
  } catch (e) {
    throw new Error(`The AI couldn't be reached: ${(e as Error).message}`);
  }
  let ai;
  try { ai = parseAnswer(reply); } catch {
    return done({ status: 'unverified', answer: UNVERIFIED, citations: [], sources: hits.slice(0, 2) });
  }
  if (!ai.found) return done({ status: 'not_covered', answer: NOT_COVERED, citations: [], sources: closest });

  // 4. Check every citation: the section must be one we sent, and the quote must really be in it
  const { citations, removed } = checkCitations(ai, hits);
  if (!citations.length || !ai.answer.trim()) {
    return done({ status: 'unverified', answer: UNVERIFIED, citations: [], sources: hits.slice(0, 2), removed });
  }
  const cited = new Set(citations.map(c => c.ref));
  return done({
    status: 'answered', answer: ai.answer.trim(), citations, removed,
    sources: hits.filter(h => cited.has(h.ref)),
  });
}

/**
 * Searches, then re-ranks: a section where the question's words appear together in one sentence
 * beats a section that only mentions them here and there.
 */
export async function retrieve(question: string, searcher: Searcher, k: number): Promise<Hit[]> {
  const hits = await searcher.search(question, k * 2);
  const groups = queryGroups(question).map(g => g.map(stem));
  const top = Math.max(...hits.map(h => h.score), 1e-9);
  return hits
    .map((h, i) => {
      // the section heading counts as part of every sentence (e.g. "Visiting times")
      const head = words(h.heading).map(stem);
      const inSentence = Math.max(0, ...splitSentences(h.body).map(s => coverage(groups, new Set([...head, ...words(s).map(stem)]))));
      return { h, i, rank: h.coverage + 0.5 * inSentence + 0.2 * (h.score / top) };
    })
    .sort((a, b) => b.rank - a.rank || a.i - b.i)
    .slice(0, k)
    .map(x => x.h);
}

/** The one or two sentences in a section that match the question best, in their original order. */
export function bestSentences(question: string, body: string, max = 2, heading = ''): string[] {
  const groups = queryGroups(question).map(g => g.map(stem));
  const head = words(heading).map(stem);
  const sentences = splitSentences(body);
  const scored = sentences.map((s, i) => ({ s, i, c: coverage(groups, new Set([...head, ...words(s).map(stem)])) }));
  const top = [...scored].sort((a, b) => b.c - a.c || a.i - b.i).slice(0, max).filter((x, j) => j === 0 || x.c > 0);
  return top.sort((a, b) => a.i - b.i).map(x => x.s);
}

export type { Hit };
