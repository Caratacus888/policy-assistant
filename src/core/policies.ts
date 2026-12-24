// Turns a policy written in markdown into sections that can be searched and quoted.
// A policy looks like:
//   # Medication Policy
//   Code: MED
//   ## 1. Purpose
//   ...text...
// Each "## " heading becomes one section, referred to as CODE-number (e.g. MED-3).

export interface Section {
  ref: string;      // e.g. "MED-3"
  num: number;      // e.g. 3
  heading: string;  // e.g. "3. Recording"
  body: string;     // the section's text
}

export interface Policy {
  code: string;     // e.g. "MED"
  title: string;    // e.g. "Medication Policy"
  reviewDate?: string; // next review due, YYYY-MM-DD, from a "Review date:" line
  sections: Section[];
}

const WORDS_PER_CHUNK = 150;

/** A short code from the title, e.g. "Lone Working Policy" -> "LON". */
export function codeFromTitle(title: string): string {
  const letters = title.replace(/policy/i, '').replace(/[^A-Za-z]/g, '').toUpperCase();
  return (letters.slice(0, 3) || 'DOC').padEnd(3, 'X');
}

export function parsePolicy(markdown: string, fallbackTitle = 'Untitled policy'): Policy {
  const lines = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let title = '';
  let code = '';
  let reviewDate: string | undefined;
  const raw: { heading: string; lines: string[] }[] = [];
  let current: { heading: string; lines: string[] } | null = null;

  for (const line of lines) {
    const h1 = line.match(/^#\s+(.+)/);
    const h2 = line.match(/^##\s+(.+)/);
    const codeLine = line.match(/^Code:\s*([A-Za-z]{2,6})\s*$/);
    if (h1 && !title) { title = h1[1].trim(); continue; }
    if (codeLine && !code) { code = codeLine[1].toUpperCase(); continue; }
    const review = line.match(/^Review date:\s*(\d{4}-\d{2}-\d{2})\s*$/i);
    if (review && !reviewDate && !current) { reviewDate = review[1]; continue; }
    if (h2) { current = { heading: h2[1].trim(), lines: [] }; raw.push(current); continue; }
    if (!current) { current = { heading: '', lines: [] }; raw.push(current); }
    current.lines.push(line);
  }

  title = title || fallbackTitle;
  code = code || codeFromTitle(title);

  // A document with no "## " headings is split into chunks of about 150 words by paragraph
  let parts = raw
    .map(r => ({ heading: r.heading, body: r.lines.join('\n').trim() }))
    .filter(p => p.body);
  if (parts.length === 1 && !parts[0].heading) parts = chunkByParagraph(parts[0].body);

  const sections = parts.map((p, i) => {
    const n = Number(p.heading.match(/^(\d+)[.)]/)?.[1] ?? i + 1);
    return { ref: `${code}-${n}`, num: n, heading: p.heading || `Part ${i + 1}`, body: p.body };
  });
  // Section numbers must be unique for the refs to work
  const seen = new Set<string>();
  sections.forEach((s, i) => {
    if (seen.has(s.ref)) { s.num = i + 1; s.ref = `${code}-${s.num}`; }
    seen.add(s.ref);
  });
  return { code, title, reviewDate, sections };
}

function chunkByParagraph(text: string): { heading: string; body: string }[] {
  const paras = text.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  const out: { heading: string; body: string }[] = [];
  let buf: string[] = [];
  let words = 0;
  for (const p of paras) {
    const w = p.split(/\s+/).length;
    if (buf.length && words + w > WORDS_PER_CHUNK) { out.push({ heading: '', body: buf.join('\n\n') }); buf = []; words = 0; }
    buf.push(p); words += w;
  }
  if (buf.length) out.push({ heading: '', body: buf.join('\n\n') });
  return out;
}

export function splitSentences(text: string): string[] {
  return text.replace(/\s+/g, ' ').match(/[^.!?]+(?:[.!?]+|$)/g)?.map(s => s.trim()).filter(Boolean) ?? [];
}
