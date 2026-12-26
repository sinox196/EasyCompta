// Pages analysées par l'IA : c'est l'unité des forfaits. Une photo = 1 page, un PDF = ses
// pages, un tableur (Excel, CSV) = 1 page.
import { PDFDocument } from 'pdf-lib';

export const SHEET_PREFIX = /^Page \d+ — tableur/;

export async function pdfPageCount(data) {
  const buf = Buffer.from(data);
  try {
    return Math.max(1, (await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false })).getPageCount());
  } catch {
    // PDF abîmé ou protégé : nombre d'objets « Page » lisibles, au moins 1.
    return Math.max(1, (buf.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length);
  }
}

/** Pages d'un document enregistré ([{mime, data}]). */
export async function documentPages(files) {
  let n = 0;
  for (const f of files) n += f.mime === 'application/pdf' ? await pdfPageCount(f.data) : 1;
  return n;
}

/** Pages contenues dans une requête à Claude (0 : simple question, sans document). */
export async function requestPages(body) {
  let n = 0;
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    for (const b of Array.isArray(m?.content) ? m.content : []) {
      if (b?.type === 'image') n++;
      else if (b?.type === 'document') n += b.source?.media_type === 'application/pdf' && b.source.data ? await pdfPageCount(Buffer.from(b.source.data, 'base64')) : 1;
      else if (b?.type === 'text' && SHEET_PREFIX.test(b.text || '')) n++;
    }
  }
  return n;
}
