// Reads an uploaded policy file (.md, .txt, .pdf or .docx) into markdown.
import mammoth from 'mammoth';
import { pdfToMarkdown, wordHtmlToMarkdown, WORD_STYLE_MAP } from './core/extract';
import { pdfLines } from './pdf';

export async function readPolicyFile(name: string, bytes: Uint8Array): Promise<string> {
  const ext = name.toLowerCase().match(/\.(\w+)$/)?.[1];
  if (ext === 'md' || ext === 'txt') return new TextDecoder().decode(bytes);
  if (ext === 'pdf') return pdfToMarkdown(await pdfLines(bytes));
  if (ext === 'docx') {
    const { value } = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }, { styleMap: WORD_STYLE_MAP });
    return wordHtmlToMarkdown(value);
  }
  throw new Error('Choose a .pdf, .docx, .md or .txt file. (Old .doc files need saving as .docx first.)');
}

