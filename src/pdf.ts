// Reads the lines of text from a PDF, with their size and position. Works in Node and in the browser.
import { getDocumentProxy } from 'unpdf';
import type { PdfLine } from './core/extract';

export async function pdfLines(bytes: Uint8Array): Promise<PdfLine[]> {
  let pdf;
  try { pdf = await getDocumentProxy(bytes); } catch { throw new Error("That PDF couldn't be read. It may be damaged or password-protected."); }
  const lines: PdfLine[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const content = await (await pdf.getPage(p)).getTextContent();
    // Text arrives in pieces; pieces at the same height make one line
    let cur: PdfLine | null = null;
    for (const item of content.items as { str: string; transform: number[]; height: number }[]) {
      if (!('str' in item)) continue;
      const y = Math.round(item.transform[5]);
      if (cur && Math.abs(cur.y - y) <= 2) { cur.text += item.str; cur.size = Math.max(cur.size, item.height); }
      else { if (cur) lines.push(cur); cur = { text: item.str, size: item.height, y, page: p }; }
    }
    if (cur) lines.push(cur);
  }
  const text = lines.map(l => l.text).join('').trim();
  if (!text) throw new Error('No text was found in that PDF. It may be a scan; it needs to be a PDF with real text.');
  return lines;
}
