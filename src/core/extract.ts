// Turns the text of a PDF or Word file into the markdown the app splits into sections.
// The file reading itself is done by unpdf (PDF) and mammoth (Word); these functions only shape the text,
// so the app and the browser demo share them.

export interface PdfLine { text: string; size: number; y: number; page: number }

const NUMBERED_HEADING = /^\d{1,2}(\.\d{1,2})?[.)]?\s+[A-Z][^.!?]{1,70}$/;

/**
 * Headings are found two ways: text noticeably bigger than the body text, or a short numbered line
 * ("3. Recording"). The biggest line at the top becomes the title.
 */
export function pdfToMarkdown(lines: PdfLine[]): string {
  const clean = lines.map(l => ({ ...l, text: l.text.replace(/\s+/g, ' ').trim() })).filter(l => l.text);
  if (!clean.length) return '';
  // The body size is the size most of the text is written in
  const bySize = new Map<number, number>();
  for (const l of clean) { const s = Math.round(l.size); bySize.set(s, (bySize.get(s) ?? 0) + l.text.length); }
  const body = [...bySize].sort((a, b) => b[1] - a[1])[0][0];
  const biggest = Math.max(...clean.map(l => l.size));

  const out: string[] = [];
  let para: string[] = [];
  let lastY = Infinity, lastPage = clean[0].page;
  let titled = false;
  const flush = () => { if (para.length) { out.push(para.join(' ')); para = []; } };

  for (const l of clean) {
    const bigger = l.size > body * 1.15;
    const numbered = NUMBERED_HEADING.test(l.text) && l.text.length <= 80;
    if (!titled && bigger && l.size === biggest && out.length === 0 && !para.length) {
      out.push(`# ${l.text}`); titled = true; lastY = l.y; continue;
    }
    if (bigger || numbered) { flush(); out.push(`## ${l.text}`); lastY = l.y; lastPage = l.page; continue; }
    // A gap of more than about one and a half lines starts a new paragraph
    const gap = l.page === lastPage ? lastY - l.y : Infinity;
    if (gap > l.size * 1.9) flush();
    para.push(l.text);
    lastY = l.y; lastPage = l.page;
  }
  flush();
  return out.join('\n\n');
}

/** Word's HTML (from mammoth) to markdown: the title becomes "# ", headings become "## ". */
export function wordHtmlToMarkdown(html: string): string {
  const text = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const out: string[] = [];
  let titled = false;
  for (const m of html.matchAll(/<(h[1-6]|p|li)(\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
    const [, tag, attrs = '', inner] = m;
    const t = text(inner);
    if (!t) continue;
    if (/class="title"/.test(attrs) && !titled) { out.push(`# ${t}`); titled = true; }
    else if (tag.startsWith('h')) out.push(`## ${t}`);
    else if (tag === 'li') out.push(`- ${t}`);
    else out.push(t);
  }
  // Lists stay together; everything else is a paragraph
  return out.reduce((acc, line, i) => acc + (i === 0 ? '' : line.startsWith('- ') && out[i - 1].startsWith('- ') ? '\n' : '\n\n') + line, '');
}

/** The Word style names that mean "title", for mammoth's style map. */
export const WORD_STYLE_MAP = ["p[style-name='Title'] => h1.title:fresh"];

export const SUPPORTED = /\.(md|txt|pdf|docx)$/i;
