import { PDFDocument, StandardFonts, PageSizes, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { readFile } from 'node:fs/promises';
import { totals } from '../../public/books.js';

const ink = rgb(.07, .18, .24), teal = rgb(.01, .39, .40), pale = rgb(.88, .95, .94);
const stripe = rgb(.96, .975, .985), white = rgb(1, 1, 1);
const nf = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const amount = n => nf.format(n).replace(/\s/g, ' ');
const date = d => String(d).slice(0, 10).split('-').reverse().join('/');
const clean = x => String(x ?? '').normalize('NFC').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();

export async function booksPdf(type, company, query, data) {
  const ledger = type === 'ledger';
  const aux = ({ all: 'Tous les tiers', clients: 'Clients', suppliers: 'Fournisseurs' })[query.aux];
  const title = (ledger ? 'Grand livre' : 'Balance') + (aux ? ' auxiliaire' : ledger ? ' général' : ' générale');
  const pdf = await PDFDocument.create();
  pdf.setTitle(`${title} - ${company.name}`);
  pdf.setCreator('EasyCompta');
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  pdf.registerFontkit(fontkit);
  const arabic = await pdf.embedFont(await readFile(new URL('../assets/etats/DejaVuSans-Arabic.ttf', import.meta.url)));
  const latinChars = new Set(regular.getCharacterSet()), extra = new Set(arabic.getCharacterSet());
  const [w, h] = [...PageSizes.A4].reverse(), margin = 30, width = w - 2 * margin;
  const cols = ledger ? [65, 39, 45, 88, width - 515, 80, 80, 86, 32] : [95, width - 515, 100, 100, 110, 110];
  const labels = ledger ? ['Date', 'Jnl', 'Mvt', 'Réf.', 'Libellé / tiers', 'Débit', 'Crédit', 'Solde', 'Let.']
    : ['Compte', aux ? 'Tiers' : 'Intitulé', 'Débit', 'Crédit', 'Solde débiteur', 'Solde créditeur'];
  const filters = { account: 'Compte', cls: 'Classe', party: 'Tiers', label: 'Intitulé', date: 'Date', q: 'Recherche', jnl: 'Jnl', ref: 'Réf.', text: 'Libellé', mvt: 'Mvt', debit: 'Débit', credit: 'Crédit', net: 'Solde', sd: 'Solde D', sc: 'Solde C', letter: 'Let.', doc: 'Pièce', side: 'Sens' };
  const period = [query.from && 'Du ' + date(query.from), query.to && 'au ' + date(query.to)].filter(Boolean).join(' ') || 'Toutes les dates';
  const detail = [period, 'Journal ' + (query.journal || 'tous'), aux,
    ...Object.entries(filters).filter(([k]) => query[k]).map(([k, v]) => v + ' ' + clean(query[k]).slice(0, 35))].filter(Boolean).join('   /   ');
  let page, y, idx = 0;
  function draw(value, x, top, space, size = 9, font = regular, color = ink, right = false) {
    let s = clean(value);
    if (!s) return;
    if (/\p{Script=Arabic}/u.test(s)) font = arabic;
    const allowed = font === arabic ? extra : latinChars;
    s = [...s].map(c => allowed.has(c.codePointAt(0)) ? c : '?').join('');
    const measure = () => font.widthOfTextAtSize(s, size);
    if (measure() > space) size = Math.max(right ? 4 : 7, size * space / measure());
    if (measure() > space) {
      let a = 0, b = s.length;
      while (b - a > 1) {
        const mid = Math.floor((a + b) / 2);
        if (font.widthOfTextAtSize(s.slice(0, mid) + '...', size) <= space) a = mid;
        else b = mid;
      }
      s = s.slice(0, a) + '...';
    }
    page.drawText(s, { x: right ? x + space - measure() : x, y: h - top - size, font, size, color });
  }
  function row(values, bg, font = regular, color = ink) {
    if (bg) page.drawRectangle({ x: margin, y: h - y - 20, width, height: 20, color: bg });
    let x = margin;
    const sizes = values.length === 1 ? [width] : cols;
    values.forEach((v, i) => {
      draw(v, x + 5, y + 5, sizes[i] - 10, 8.5, font, color, ledger ? i >= 5 && i <= 7 : i >= 2);
      x += sizes[i];
    });
    y += 20;
  }
  function start() {
    page = pdf.addPage([w, h]);
    draw('EASYCOMPTA    /    COMPTABILITÉ', margin, 21, 300, 9, bold, teal);
    draw(title, margin, 36, 335, 19, bold);
    draw(company.name, margin + 340, 26, width - 340, 13, bold, ink, true);
    draw(company.matricule_fiscal ? 'MF ' + company.matricule_fiscal : '', margin + 340, 44, width - 340, 9, regular, teal, true);
    draw(detail, margin, 66, width, 9);
    y = 87;
    row(labels, ink, bold, white);
  }
  const full = (n = 1) => y + 20 * n > h - 42;
  start();
  if (!data.length) row(['Aucun mouvement pour cette sélection.'], stripe);
  if (ledger) {
    for (const g of data) {
      const heading = [g.account, g.party || g.lines[0].account_label].filter(Boolean).join(' - ');
      if (full(3)) start();
      row([heading], pale, bold, teal);
      for (const [i, l] of g.lines.entries()) {
        if (full(i === g.lines.length - 1 ? 2 : 1)) { start(); row([heading + ' (suite)'], pale, bold, teal); }
        row([date(l.entry_date), l.journal, l.mvt, l.piece_ref, [l.label, l.third_party].filter(Boolean).join(' / '),
          amount(l.debit), amount(l.credit), amount(l.running), l.lettre], idx++ % 2 ? stripe : null);
      }
      const t = totals(g.lines);
      row(['', '', '', '', 'Sous-total ' + g.account, amount(t.debit), amount(t.credit), amount(t.net), ''], stripe, bold);
    }
  } else {
    for (const a of data) {
      if (full()) start();
      row([a.account, a.label, amount(a.debit), amount(a.credit), a.sd ? amount(a.sd) : '', a.sc ? amount(a.sc) : ''], idx++ % 2 ? stripe : null);
    }
  }
  if (full()) start();
  const t = totals(ledger ? data.flatMap(g => g.lines) : data);
  row(ledger ? ['', '', '', '', 'Total général', amount(t.debit), amount(t.credit), amount(t.net), '']
    : ['', 'Total général', amount(t.debit), amount(t.credit), amount(t.sd), amount(t.sc)], teal, bold, white);
  const pages = pdf.getPages();
  pages.forEach((p, i) => {
    page = p;
    draw('Montants en dinars tunisiens (TND)', margin, h - 28, width / 2, 8, regular, teal);
    draw(`${i + 1} / ${pages.length}`, margin, h - 28, width, 9, bold, ink, true);
  });
  return pdf.save();
}
