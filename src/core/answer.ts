// Answers one question: search the policies, ask the AI using only what was found,
// then check the AI's answer in code before anyone sees it.
import { systemPrompt, userPrompt, parseAnswer } from './prompt';
import { checkCitations, looksLikeInjection, notesFor, NOT_COVERED, OFF_TOPIC, UNVERIFIED } from './guardrails';
import { splitSentences } from './policies';
import { queryGroups, stem, coverage, words } from './text';
import type { Hit, Llm, Result, Searcher, Turn } from './types';

export interface AskOptions {
  searcher: Searcher;
  llm: Llm | null;      // null = no API key: show the best matching policy text instead
  org: string;
  k?: number;           // how many sections to give the AI
  minCoverage?: number; // below this, the question isn't treated as covered by the policies
  history?: Turn[];     // earlier questions and answers in the same conversation
}

export const DEFAULT_K = 4;
export const DEFAULT_MIN_COVERAGE = 0.34;
const MAX_HISTORY = 3;

/**
 * A question that refers back to the last one ("what if they refuse again?") is searched
 * together with the previous question, so the search knows what "they" means.
 * Being short isn't enough: "What is the wifi password?" is a new question, not a follow-up.
 */
export function isFollowUp(question: string, history: Turn[]): boolean {
  if (!history.length) return false;
  return /\b(they|them|their|it|its|this|that|those|these|he|she|her|him|his|again|instead|also|then|what about|and if|what if|how about)\b/i.test(question);
}

export async function ask(question: string, opt: AskOptions): Promise<Result> {
  const t0 = Date.now();
  const q = question.trim().slice(0, 1000);
  if (!q) throw new Error('Type a question first.');
  const history = (opt.history ?? []).slice(-MAX_HISTORY);
  const followUp = isFollowUp(q, history);
  const notes = notesFor(q);
  const base = { question: q, notes, mode: (opt.llm ? 'ai' : 'extractive') as Result['mode'], removed: 0, tokensIn: 0, tokensOut: 0, followUp };
  const done = (r: Partial<Result> & Pick<Result, 'status' | 'answer' | 'citations' | 'sources'>): Result => ({ ...base, ...r, ms: Date.now() - t0 });

  // 0. An attempt to change the instructions is refused in code, before any search or AI call
  if (looksLikeInjection(q)) return done({ status: 'not_covered', answer: OFF_TOPIC, citations: [], sources: [] });

  const searchText = followUp ? `${history[history.length - 1].question} ${q}` : q;
  const hits = await retrieve(searchText, opt.searcher, opt.k ?? DEFAULT_K);
  const best = Math.max(0, ...hits.map(h => h.coverage));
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
      citations: [{ ref: top.ref, title: top.title, heading: top.heading, quote: sentences[0], version: top.version }], sources: [top],
    });
  }

  // 3. Ask the AI, using only the sections found (earlier turns are context, not sources)
  let reply;
  try {
    reply = await opt.llm.complete(systemPrompt(opt.org), userPrompt(q, hits, history));
  } catch (e) {
    throw new Error(`The AI couldn't be reached: ${(e as Error).message}`);
  }
  const usage = { tokensIn: reply.inputTokens ?? 0, tokensOut: reply.outputTokens ?? 0 };
  let ai;
  try { ai = parseAnswer(reply.text); } catch {
    return done({ ...usage, status: 'unverified', answer: UNVERIFIED, citations: [], sources: hits.slice(0, 2) });
  }
  if (!ai.found) return done({ ...usage, status: 'not_covered', answer: NOT_COVERED, citations: [], sources: closest });

  // 4. Check every citation: the section must be one we sent, and the quote must really be in it
  const { citations, removed } = checkCitations(ai, hits);
  if (!citations.length || !ai.answer.trim()) {
    return done({ ...usage, status: 'unverified', answer: UNVERIFIED, citations: [], sources: hits.slice(0, 2), removed });
  }
  const cited = new Set(citations.map(c => c.ref));
  return done({
    ...usage, status: 'answered', answer: ai.answer.trim(), citations, removed,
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

/** Estimated cost in dollars, from token counts and prices per million tokens. */
export function costOf(tokensIn: number, tokensOut: number, priceIn: number, priceOut: number): number {
  return (tokensIn * priceIn + tokensOut * priceOut) / 1_000_000;
}

export type { Hit };
