// Fil séparé de backup-files.js : met en forme les fichiers Excel et PDF (aucun accès à la base).
import { parentPort } from 'node:worker_threads';
import { buildWorkbook, axeaneLedgerWorkbook } from './xlsx-export.js';
import { financialPdf } from './accounting/etats-pdf.js';
import { declarationPdf } from './accounting/declaration-pdf.js';

const MAKERS = { table: buildWorkbook, ledger: axeaneLedgerWorkbook, etats: financialPdf, declaration: declarationPdf };

parentPort.on('message', async ({ kind, args }) => {
  try {
    parentPort.postMessage({ data: new Uint8Array(await MAKERS[kind](...args)) });
  } catch (err) {
    parentPort.postMessage({ error: err.message || String(err) });
  }
});
