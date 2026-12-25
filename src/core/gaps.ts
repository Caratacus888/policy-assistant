// "Answer it": a manager writes the answer to a question the policies didn't cover,
// it's added to a policy as a new section, and the app checks it can now answer the question.
import { parsePolicy } from './policies';
import type { Result } from './types';

export const FAQ_CODE = 'FAQ';

/** The same question asked slightly differently ("Can I park overnight?" / "can i park overnight") counts once. */
export function questionKey(q: string): string {
  return q.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** A starting heading from the question, e.g. "Can I park in the staff car park overnight?" -> "Parking in the staff car park overnight". */
export function suggestHeading(question: string): string {
  let t = question.trim().replace(/[?.!]+$/, '');
  t = t.replace(/^(can|may|do|does|is|are|should|will|what|when|where|who|how|why)\s+(i|we|staff|you|the|a|there)?\s*/i, '');
  t = t.replace(/^(park|parking)\b/i, 'Parking');
  return t ? t[0].toUpperCase() + t.slice(1, 80) : 'New section';
}

/** A new, empty Staff FAQ policy, for answers that don't belong in an existing policy. */
export function faqMarkdown(org: string): string {
  return `# Staff FAQ\nCode: ${FAQ_CODE}\n\n## 1. About this FAQ\nAnswers to questions staff have asked at ${org} that the other policies don't cover.`;
}

/** The policy's text with the answer added as the next numbered section. Returns the new text and the new section's ref. */
export function addAnswerSection(markdown: string, heading: string, answer: string): { markdown: string; ref: string } {
  const p = parsePolicy(markdown);
  const next = Math.max(0, ...p.sections.map(s => s.num)) + 1;
  const clean = (s: string) => s.replace(/\r\n?/g, '\n').trim();
  const text = `${clean(markdown)}\n\n## ${next}. ${clean(heading).replace(/^#+\s*/, '').replace(/\n/g, ' ')}\n${clean(answer)}\n`;
  const added = parsePolicy(text).sections.at(-1)!;
  return { markdown: text, ref: added.ref };
}

/** Does the app now answer the question from the new section (or at least from that policy)? */
export function answeredFrom(r: Result, code: string, ref: string): boolean {
  if (r.status !== 'answered') return false;
  return r.citations.some(c => c.ref === ref) || r.citations.some(c => c.ref.startsWith(`${code}-`));
}
