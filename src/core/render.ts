// HTML for an answer. Shared by the web app and the browser demo so both look the same.
import type { Result, Turn } from './types';
import { normalise } from './guardrails';

export const h = (s: unknown): string => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Plain text with line breaks and "- " lists, safely escaped. */
export function textHtml(text: string): string {
  const blocks = text.trim().split(/\n\s*\n/);
  return blocks.map(b => {
    const lines = b.split('\n');
    if (lines.every(l => /^\s*([-*•]|\d+[.)])\s+/.test(l))) {
      const ordered = /^\s*\d/.test(lines[0]);
      const items = lines.map(l => `<li>${h(l.replace(/^\s*([-*•]|\d+[.)])\s+/, ''))}</li>`).join('');
      return ordered ? `<ol>${items}</ol>` : `<ul>${items}</ul>`;
    }
    return `<p>${lines.map(h).join('<br>')}</p>`;
  }).join('');
}

export const STATUS: Record<Result['status'], [string, string]> = {
  answered: ['green', 'Answered from the policies'],
  not_covered: ['amber', 'Not covered by the policies'],
  unverified: ['red', 'Answer not shown: it could not be checked'],
};

/** A link to a policy section, with the quote to highlight. */
export type LinkFn = (ref: string, quote?: string) => string;

export function resultHtml(r: Result, link: LinkFn, extra = ''): string {
  const [colour, label] = STATUS[r.status];
  const notes = r.notes.map(n => `<div class="urgent">${h(n)}</div>`).join('');
  const mode = r.mode === 'extractive' && r.status === 'answered'
    ? '<p class="note">No AI key is set, so this shows the closest sentences from the policy rather than an AI-written answer.</p>' : '';
  const removed = r.removed
    ? `<p class="small muted">The checks removed ${r.removed} citation${r.removed === 1 ? '' : 's'} that ${r.removed === 1 ? "wasn't" : "weren't"} word for word in the policies.</p>` : '';
  const cites = r.citations.length
    ? `<h4>From the policies</h4>${r.citations.map(c => `<blockquote><p>“${h(c.quote)}”</p><a href="${h(link(c.ref, c.quote))}">${h(c.ref)} · ${h(c.title)}${c.version ? ` (v${c.version})` : ''} › ${h(c.heading)}</a></blockquote>`).join('')}` : '';
  const closest = r.status !== 'answered' && r.sources.length
    ? `<h4>Closest sections</h4><ul class="plain">${r.sources.map(s => `<li><a href="${h(link(s.ref))}">${h(s.ref)} · ${h(s.title)} › ${h(s.heading)}</a></li>`).join('')}</ul>` : '';
  const meta = [`${r.ms} ms`, r.tokensIn ? `${r.tokensIn + r.tokensOut} tokens` : '', r.followUp ? 'read as a follow-up to your last question' : ''].filter(Boolean).join(' · ');
  return `<section class="card answer">${notes}
    <div class="row"><span class="badge ${colour}">${label}</span><span class="small muted">${h(meta)}</span></div>
    <p class="q">${h(r.question)}</p>
    <div class="a">${textHtml(r.answer)}</div>${mode}${cites}${removed}${closest}${extra}</section>`;
}

/** The earlier questions in a conversation, shown above the newest answer. */
export function threadHtml(turns: Turn[]): string {
  if (!turns.length) return '';
  return `<section class="card thread"><h4>Earlier in this conversation</h4>${turns.map(t =>
    `<div class="turn"><p class="tq">${h(t.question)}</p><div class="ta">${textHtml(t.answer)}</div></div>`).join('')}</section>`;
}

/** A section's text with the quoted words highlighted. */
export function highlightQuote(body: string, quote: string | undefined): string {
  const safe = textHtml(body);
  if (!quote || normalise(quote).length < 12) return safe;
  const esc = h(quote.trim().replace(/[.,;:!?]+$/, ''));
  const i = safe.indexOf(esc);
  return i < 0 ? safe : `${safe.slice(0, i)}<mark>${esc}</mark>${safe.slice(i + esc.length)}`;
}

export const EXAMPLES = [
  'What should I do if a resident refuses their tablets?',
  'I feel poorly. When do I need to phone in?',
  'A resident has fallen and hit her head. What do I do?',
  'Who do I tell if I think a resident is being abused?',
  'How often is the fire alarm tested?',
  'Can I park in the staff car park overnight?',
];
