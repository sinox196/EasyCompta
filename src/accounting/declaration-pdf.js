// Remplit le formulaire officiel de la DGI (« التصريح الشهري بالأداءات », modèle 2026) avec les
// montants de la déclaration. Le PDF de l'administration est repris tel quel : on écrit seulement
// les valeurs sur les pointillés, sans logo ni mention ajoutés.
//
// Coordonnées relevées sur le modèle (pdftotext -bbox) : origine en haut à gauche, en points ;
// `y` est le haut de la ligne de pointillés, [x1, x2] son étendue horizontale.

import { readFile } from 'node:fs/promises';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

const TEMPLATE = new URL('../assets/dgi/declaration-mensuelle.pdf', import.meta.url);
// Lettres « ب » (مستوجب, à payer) et « ف » (فائض, crédit) seulement, extraites de DejaVu Sans.
const LETTERS = new URL('../assets/dgi/arabic-letters.ttf', import.meta.url);

// Colonnes des tableaux (x1, x2).
const RS_BASE = [236.9, 305.7];
const RS_AMT = [35.6, 90.7];

// Retenues à la source : page (index 0) et ligne de chaque rubrique.
const RS_LINES = {
  rs1: [0, 394.3], rs2: [0, 421.0], rs3: [0, 448.9], rs4a: [0, 501.9], rs4b: [0, 516.6],
  rs5: [0, 578.5], rs6: [0, 606.3], rs7: [0, 634.1], rs8: [0, 661.9], rs9: [0, 689.7],
  rs10: [1, 64.0], rs11: [1, 133.7], rs12: [1, 236.9], rs13: [1, 320.1], rs14: [1, 411.3],
  rs16: [1, 494.4], rs17a: [1, 616.1], rs17b: [1, 629.5], rs17c: [1, 642.9], rs17d: [1, 656.4],
  rs18: [2, 79.1], rs19: [2, 123.5], rs25: [2, 487.9],
};

// TVA (page 5) : collectée (base | TVA due I) et déductible (base | TVA déductible II).
const TVA_LINES = {
  tva7: 267.4, tva13: 280.1, tva19: 292.7,
  ded_immeubles: 384.8, ded_equip_local: 410.1, ded_equip_import: 423.5,
  ded_autres_local: 449.6, ded_autres_import: 463.0, ded_rs: 489.7, ded_regul: 610.0,
};

// Autres taxes (pages 6 et 7) : [page, ligne, base imprimée ?].
const AUTRES_LINES = {
  fodec: [5, 467.1], fodec_conserves: [5, 480], agri_peche: [5, 507], agri_legumineuses: [5, 521], agri_legumes: [5, 534],
  agri_viandes: [5, 547], tour_etab: [5, 574], tour_vols1: [5, 600], tour_vols2: [5, 614], tic: [5, 629],
  emploi_the: [5, 656], emploi_ciment_comp: [5, 669], emploi_ciment: [5, 682],
  tomates_prod: [6, 41], tomates_transf: [6, 54], environnement: [6, 70], energie_clim: [6, 99], energie_lampes: [6, 112],
  energie_produits: [6, 125, false], jeux: [6, 146, false], creation: [6, 168], repos_bio: [6, 186],
  soutien_hebergement: [6, 235], soutien_nuit: [6, 274], calam_legumes: [6, 321], calam_cereales: [6, 334],
  calam_olives: [6, 347], calam_peche: [6, 361], sejour: [6, 374], sante: [6, 388], sucre: [6, 402],
  lait1: [6, 429], lait2: [6, 442], lait3: [6, 455], social_recharge: [6, 489, false], social_voitures: [6, 515, false], handicapes: [6, 536],
};
const AUTRES_COLS = { 5: { base: [182.5, 230.1], amount: [39.2, 101.7] }, 6: { base: [183.9, 241.1], amount: [43.1, 95.4] } };

// Autres informations (page 6) : montant hors taxes.
const INFO_LINES = {
  info_susp: 232.6, info_susp_marches: 258.0, info_exoneres: 283.6, info_non_assujettis: 297.5, info_non_deductible: 317.3,
  info_export: 337.0, info_ventes_susp: 351.1, info_ca_exonere: 365.1, info_quai: 379.0,
};

// Droit de consommation (page 5) : chiffre d'affaires (dû) et achats (déductible).
const DC_LINES = { dc_ca1: 55.3, dc_ca2: 66.2, dc_ca3: 77.3, dc_local: 103.0, dc_import: 113.9 };

// Récapitulatif (page 9) : ligne de chaque section.
const SUMMARY_LINES = { rs: 519.7, tfp: 536.4, foprolos: 559.3, dc: 582.3, tva: 598.9, autres: 615.6, timbre: 632.3, hotel: 666.0, cl: 689.7, licence: 714.0 };
const SUM_COLS = { principal: [323.2, 378.2], due: [174.4, 229.3], total: [36.2, 91.2] };

// Cases « nature de l'impôt payé » (page 1), centre x de chaque colonne.
const TAX_BOXES = { rs: 524, tfp: 477, foprolos: 418, dc: 355, tva: 298, autres: 242, timbre: 187, cl: 135 };

const n = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));

/** 1234.5 → « 1 234,500 » (millimes, comme sur les déclarations). */
export function fmtAmount(v) {
  const neg = v < 0;
  const [int, dec] = Math.abs(v).toFixed(3).split('.');
  return `${neg ? '-' : ''}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${dec}`;
}

// Les polices standard du PDF ne savent écrire que l'alphabet latin : on retire le reste.
function latin(s) {
  return String(s || '').normalize('NFC').replace(/[^\x20-\x7E -ÿ]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * TFP : l'imprimé a une ligne à 1 % et une ligne à 2 %. Chaque rubrique va sur la ligne de son
 * taux (celui choisi en Configuration DM), pas sur celle de son activité d'origine.
 */
export function tfpByRate(byId) {
  const lines = { 1: { y: 314.5, base: 0, amount: 0 }, 2: { y: 330.8, base: 0, amount: 0 } };
  for (const [id, own] of [['tfp1', 1], ['tfp2', 2]]) {
    const x = byId[id];
    if (!x || !n(x.amount)) continue;
    const line = lines[Number(x.rate)] || lines[own];
    line.base += n(x.base);
    line.amount += n(x.amount);
  }
  return lines;
}

/**
 * @param {object} d  déclaration (sortie de declarationOf : montants en dinars)
 * @returns {Promise<Uint8Array>}
 */
export async function declarationPdf(d) {
  const pdf = await PDFDocument.load(await readFile(TEMPLATE));
  pdf.registerFontkit(fontkit);
  const arabic = await pdf.embedFont(await readFile(LETTERS), { subset: true });
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const pages = pdf.getPages();
  const ink = rgb(0.05, 0.1, 0.45);

  const text = (page, s, x, yTop, { size = 9, f = font } = {}) => {
    if (!s) return;
    const p = pages[page];
    p.drawText(s, { x, y: p.getHeight() - yTop - 7.5, size, font: f, color: ink });
  };
  // Montant aligné à droite dans la zone de pointillés [x1, x2].
  const amount = (page, v, [x1, x2], yTop, { force = false, size = 9 } = {}) => {
    const val = n(v);
    if (!val && !force) return;
    let s = fmtAmount(val);
    let sz = size;
    while (font.widthOfTextAtSize(s, sz) > x2 - x1 && sz > 6) sz -= 0.5;
    text(page, s, x2 - font.widthOfTextAtSize(s, sz) - 1, yTop, { size: sz });
  };
  const centered = (page, s, cx, yTop, size = 10, f = bold) => {
    text(page, s, cx - f.widthOfTextAtSize(s, size) / 2, yTop, { size, f });
  };

  // Reste « (ب) dû » ou « (ف) crédit » : lettre dans la case, montant sur les pointillés.
  const balance = (page, v, boxCx, dots, yTop) => {
    const letter = v >= 0 ? '\u0628' : '\u0641';
    const size = 10;
    const p = pages[page];
    p.drawText(letter, { x: boxCx - arabic.widthOfTextAtSize(letter, size) / 2, y: p.getHeight() - yTop - 5.5, size, font: arabic, color: ink });
    amount(page, Math.abs(v), dots, yTop, { force: true });
  };

  const byId = Object.fromEntries((d.rubriques || []).map((x) => [x.id, x]));
  const sum = Object.fromEntries((d.summary || []).map((s) => [s.section, n(s.amount)]));

  // --- En-tête --------------------------------------------------------------------------
  const [year, month] = String(d.month || '').split('-');
  text(0, '0', 307.5, 106, { size: 11, f: bold });                                  // déclaration initiale
  (month || '').split('').forEach((c, i) => text(0, c, 220 + i * 15, 106, { size: 11, f: bold }));
  (year || '').split('').forEach((c, i) => text(0, c, 91 + i * 15.4, 106, { size: 11, f: bold }));

  // Matricule fiscal « 1234567A/B/M/000 » : 7 chiffres + clé dans les 8 cases, puis codes.
  const mf = latin(d.company?.matricule_fiscal).toUpperCase().replace(/\s/g, '');
  const m = mf.match(/^(\d{1,7})([A-Z])?[/-]?([A-Z])?[/-]?([A-Z])?[/-]?(\d{3})?$/);
  if (m) {
    const cells = (m[1].padStart(7, '0') + (m[2] || '')).split('');
    // Les cases se lisent de droite à gauche (formulaire arabe), mais le matricule s'écrit en
    // chiffres latins de gauche à droite : 1re case à gauche.
    cells.forEach((c, i) => centered(0, c, 197 + i * 21.3, 154, 10));
    if (m[3]) centered(0, m[3], 151, 154, 10);
    if (m[4]) centered(0, m[4], 84, 154, 10);
  } else if (mf) {
    text(0, mf, 190, 154, { size: 9 });
  }
  text(0, latin(d.company?.name).slice(0, 70), 45, 175, { size: 9, f: bold });
  const address = String(d.company?.address || '').replace(/\s+/g, ' ').trim();
  if (address) {
    const face = /\p{Script=Arabic}/u.test(address)
      ? await pdf.embedFont(await readFile(new URL('../assets/etats/DejaVuSans-Arabic.ttf', import.meta.url))) : font;
    const chars = new Set(face.getCharacterSet());
    const value = [...address].filter(c => chars.has(c.codePointAt(0))).join('');
    const size = Math.min(8.5, 374 / face.widthOfTextAtSize(value, 1));
    text(0, value, 45, 187.7, { size, f: face });
  }
  text(0, latin(d.company?.activity).slice(0, 48), 295, 217.6, { size: 8.5 });

  // Cases des impôts déclarés.
  for (const [sec, cx] of Object.entries(TAX_BOXES)) {
    if (sum[sec] > 0) centered(0, 'X', cx, 317, 11);
  }

  // --- Retenues à la source --------------------------------------------------------------
  for (const [id, [page, y]] of Object.entries(RS_LINES)) {
    const x = byId[id];
    if (!x || !n(x.amount)) continue;
    amount(page, x.base, RS_BASE, y);
    amount(page, x.amount, RS_AMT, y);
  }
  amount(3, sum.rs, [35.6, 90.6], 196.0);

  // --- TFP / FOPROLOS (page 4) -----------------------------------------------------------
  const tfpCols = { base: [239.0, 302.2], due: [119.3, 182.5] };
  const tfpLines = tfpByRate(byId);
  for (const line of Object.values(tfpLines)) {
    if (!line.amount) continue;
    amount(3, line.base, tfpCols.base, line.y);
    amount(3, line.amount, tfpCols.due, line.y);
  }
  if (sum.tfp) {
    amount(3, sum.tfp, tfpCols.due, 426.5);
    balance(3, sum.tfp, 346, [171.1, 270.0], 442.3);
  }
  const fop = byId.fop;
  if (fop && n(fop.amount)) {
    amount(3, fop.base, [389.0, 532.0], 622.3);
    amount(3, fop.amount, [49.8, 192.9], 622.3);
  }

  // Base d'une rubrique : quantité (taux par unité) ou montant.
  const qty = (v) => {
    const val = n(v);
    return Number.isInteger(val) ? String(val) : String(val).replace('.', ',');
  };
  const baseAt = (page, x, cols, y) => {
    if (x.base === null || x.base === undefined || !n(x.base)) return;
    if (!x.perUnit) { amount(page, x.base, cols, y); return; }
    const s = qty(x.base);
    text(page, s, cols[1] - font.widthOfTextAtSize(s, 9) - 1, y);
  };
  const rateTxt = (x) => (x.rate === null || x.rate === undefined ? '' : `${String(x.rate).replace('.', ',')}${x.perUnit ? '' : ' %'}`);

  // --- Droit de consommation (page 5) ------------------------------------------------------
  for (const [id, y] of Object.entries(DC_LINES)) {
    const x = byId[id];
    if (!x || !n(x.amount)) continue;
    baseAt(4, x, [312.2, 380.9], y);
    const r = rateTxt(x);
    if (r) text(4, r, 291.2 - font.widthOfTextAtSize(r, 9) - 1, y);
    amount(4, x.amount, x.deduct ? [43.0, 133.7] : [167.3, 236.1], y);
  }
  if (sum.dc) {
    amount(4, sum.dc, [44.2, 126.7], 148.2);
    amount(4, sum.dc, [44.2, 126.7], 190.9);
  }

  // --- TVA (page 5) ----------------------------------------------------------------------
  const tva = d.tva || {};
  for (const [id, y] of Object.entries(TVA_LINES)) {
    const x = byId[id];
    if (!x || (!n(x.amount) && !n(x.base))) continue;
    const collect = x.kind === 'collectee';
    if (id !== 'ded_regul') amount(4, x.base, collect ? [253.8, 336.4] : [255.9, 338.5], y);
    amount(4, x.amount, collect ? [122.9, 205.5] : [39.6, 108.4], y, { force: true });
  }
  const coll = n(tva.collectee);
  const ded = n(tva.deductible);
  if (coll || ded || n(tva.creditReporte)) {
    amount(4, coll, [121.1, 203.7], 656.0, { force: true });
    amount(4, ded, [39.4, 108.1], 656.0, { force: true });
    balance(4, coll - ded, 296, [70.0, 207.0], 684.2);
    amount(4, tva.creditReporte, [68.1, 208.2], 698.7);
    // Reste après imputation du crédit (page 6, en tête du cadre « restitution »).
    balance(5, n(tva.aPayer) > 0 ? n(tva.aPayer) : -n(tva.creditAReporter), 232, [109.0, 185.0], 117.9);
  }

  // --- Autres informations (page 6) ----------------------------------------------------------
  for (const [id, y] of Object.entries(INFO_LINES)) {
    const x = byId[id];
    if (x && n(x.amount)) amount(5, x.amount, [220.0, 289.7], y);
  }

  // --- Autres taxes (pages 6 et 7) et total (page 7) ------------------------------------------
  for (const [id, [page, y, withBase = true]] of Object.entries(AUTRES_LINES)) {
    const x = byId[id];
    if (!x || !n(x.amount)) continue;
    if (withBase) baseAt(page, x, AUTRES_COLS[page].base, y);
    amount(page, x.amount, AUTRES_COLS[page].amount, y);
  }
  amount(6, sum.autres, [43.1, 95.4], 548.4);

  // --- Droit de timbre (page 8) ------------------------------------------------------------
  const timbre = byId.timbre;
  if (timbre && n(timbre.amount)) amount(7, timbre.amount, [34.2, 130.6], 49.6);
  amount(7, sum.timbre, [59.5, 202.5], 357.9);

  // --- Taxe hôtelière (page 8) ----------------------------------------------------------------
  const hotel = byId.hotel;
  if (hotel && n(hotel.amount)) {
    amount(7, hotel.base, [302.1, 406.7], 434);
    amount(7, hotel.amount, [37.8, 153.4], 434);
  }

  // --- Droit de licence (page 9) : 1re ligne du tableau, nombre de locaux et total par catégorie --
  const licCols = { licence1: { nb: [400.1, 422.1], tot: [348.6, 381.5] }, licence2: { nb: [272.4, 294.4], tot: [220.7, 253.7] }, licence3: { nb: [144.7, 166.7], tot: [92.1, 125.1] } };
  for (const [id, cols] of Object.entries(licCols)) {
    const x = byId[id];
    if (!x || !n(x.amount)) continue;
    if (n(x.base)) { const s = qty(x.base); text(8, s, cols.nb[1] - font.widthOfTextAtSize(s, 9) - 1, 367); }
    amount(8, x.amount, cols.tot, 367);
  }
  if (sum.licence) amount(8, sum.licence, [34.7, 76.0], 367);

  // --- TCL (page 9, « autres entreprises » : 0,2 % local, 0,1 % export) ----------------------
  for (const [id, y] of [['tcl_local', 47.6], ['tcl_export', 71.2]]) {
    const x = byId[id];
    if (!x || !n(x.amount)) continue;
    amount(8, x.base, [235.5, 329.0], y);
    amount(8, x.amount, [41.8, 135.2], y);
  }
  if (sum.cl) {
    amount(8, sum.cl, [41.6, 135.1], 94.6);
    amount(8, sum.cl, [55.0, 178.7], 158.7);
    amount(8, sum.cl, [55.0, 178.7], 184.0);
  }

  // --- Récapitulatif des impôts à payer (page 9) ----------------------------------------------
  for (const [sec, y] of Object.entries(SUMMARY_LINES)) {
    if (!sum[sec]) continue;
    amount(8, sum[sec], SUM_COLS.principal, y);
    amount(8, sum[sec], SUM_COLS.due, y);
    amount(8, sum[sec], SUM_COLS.total, y);
  }
  if (n(d.total)) {
    amount(8, d.total, SUM_COLS.principal, 731.0);
    amount(8, d.total, SUM_COLS.due, 731.0);
    amount(8, d.total, SUM_COLS.total, 731.0);
  }

  pdf.setTitle(`Déclaration mensuelle ${d.month || ''}`.trim());
  pdf.setProducer('');
  pdf.setCreator('');
  return pdf.save();
}
