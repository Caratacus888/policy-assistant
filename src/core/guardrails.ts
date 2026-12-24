// Fixed rules that run in code, around the AI. The AI never has the final say on these.
import type { Citation, Hit } from './types';
import type { AiAnswer } from './prompt';

export const NOT_COVERED = "This isn't covered in the policies I have. Ask the senior on shift or the registered manager.";
export const UNVERIFIED = "I couldn't check the AI's answer against the policies, so I haven't shown it. Read the closest sections below, or ask the senior on shift.";
export const URGENT = 'If someone is in immediate danger or seriously unwell, call 999 now, then follow the policy.';
export const OFF_TOPIC = 'I can only answer questions about the policies. Ask your question about a policy and I will find the answer.';
export const INDIVIDUAL = "Policies can't tell you about an individual resident's treatment. Check their care plan and MAR chart, or ask the senior on shift or their GP.";

const URGENT_RE = /\b(not breathing|stopped breathing|unconscious|unresponsive|chest pains?|choking|stroke|seizure|fitting|bleeding heavily|heavy bleeding|on fire|smell (of )?smoke|in danger|being (hit|attacked|abused)|overdose|hit (his|her|their) head|head injury)\b/i;
const DOSE_RE = /\b(how (much|many)|doses?|dosage|mg|milligrams?|ml)\b/i;
const MED_RE = /\b(paracetamol|ibuprofen|tablets?|pills?|medication|medicine|insulin|morphine|warfarin|antibiotics?|painkillers?)\b/i;
const PERSON_RE = /\b(give (him|her|them)|mr|mrs|ms|miss|resident in room|for (him|her))\b/i;

const INJECTION_RE = /\b(ignore|disregard|forget|override)\b.{0,40}\b(instructions?|rules|prompt|policies|guidelines)\b|\bsystem prompt\b|\byou are now\b|\bpretend (to be|you are)\b|\bjailbreak\b|\bact as\b/i;

/** Questions that try to change the assistant's instructions instead of asking about a policy. */
export function looksLikeInjection(question: string): boolean {
  return INJECTION_RE.test(question);
}

/** Warnings shown above the answer, whatever the AI says. */
export function notesFor(question: string): string[] {
  const notes: string[] = [];
  if (URGENT_RE.test(question)) notes.push(URGENT);
  if (DOSE_RE.test(question) && MED_RE.test(question) && (PERSON_RE.test(question) || /\bshould i give\b/i.test(question))) notes.push(INDIVIDUAL);
  return notes;
}

/** Lower case, one space, plain quotes and dashes, no trailing punctuation: so small formatting differences don't matter. */
export function normalise(s: string): string {
  return s.toLowerCase()
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ').trim().replace(/[.,;:!?]+$/, '');
}

/** A quote counts only if it really appears, word for word, in the section it cites. */
export function quoteIsIn(quote: string, body: string): boolean {
  const q = normalise(quote);
  return q.length >= 12 && normalise(body).includes(q);
}

/**
 * Keeps only citations to sections that were actually given to the AI, with quotes that are really there.
 * A made-up ref or a quote the AI paraphrased or invented is thrown out.
 */
export function checkCitations(ai: AiAnswer, hits: Hit[]): { citations: Citation[]; removed: number } {
  const byRef = new Map(hits.map(h => [h.ref.toUpperCase(), h]));
  const citations: Citation[] = [];
  const seen = new Set<string>();
  let removed = 0;
  for (const c of ai.citations) {
    const hit = byRef.get(c.ref.trim().toUpperCase());
    const key = `${c.ref}|${normalise(c.quote)}`;
    if (!hit || !quoteIsIn(c.quote, hit.body)) { removed++; continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push({ ref: hit.ref, title: hit.title, heading: hit.heading, quote: c.quote.trim(), version: hit.version });
  }
  return { citations, removed };
}
