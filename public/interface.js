// Pictogrammes du site. Les libellés accessibles restent sur les commandes.
const paths = {
  bell: "M4 17h16l-2-4V9a6 6 0 1 0-12 0v4z M10 20q2 3 4 0",
  star: "M12 2l3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z",
  refresh: "M20 10a8 8 0 1 0 0 5 M20 4v6h-6",
  clients: 'M16 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2 M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M17 4a4 4 0 0 1 0 7.5 M22 21v-2a5 5 0 0 0-4-5',
  agent: 'M9 5H5a2 2 0 0 0-2 2v13h16v-4 M8 12l3 3L21 5',
  dashboard: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  documents: 'M6 2h8l5 5v15H5V2z M14 2v6h5 M9 12h6 M9 16h4',
  journal: 'M5 3h15v18H5z M9 3v18 M3 8h3 M3 16h3 M12 8h5 M12 12h4',
  echeancier: 'M3 5h18v16H3z M3 10h18 M7 3v4 M17 3v4 M9 15l2 2 4-4',
  balance: 'M12 3v18 M8 21h8 M3 7l18-2 M5 7l-3.5 8a5 5 0 0 0 7 0z M19 5l-3.5 8a5 5 0 0 0 7 0z',
  plan: 'M4 5h2v2H4z M4 12h2v2H4z M4 19h2v2H4z M10 6h10 M10 13h10 M10 20h10',
  ouverture: 'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0 M12 14v3',
  etats: 'M3 3v18h18 M8 16v-5 M13 16V6 M18 16V9',
  immobilisations: 'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5 M12 12v10',
  controles: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5z M8 12l3 3 5-6',
  'declaration-config': 'M3 7h4m4 0h10M3 17h10m4 0h4 M7 5h4v4H7z M13 15h4v4h-4z',
  declaration: 'M5 3h14v18H5z M9 7h6 M9 12h1 M14 12h1 M9 16h1 M14 16h1',
  tva: 'M5 19L19 5 M10 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M20 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  telephone: 'M7 2h10a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z M11 18h2',
  aide: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M9 9a3 3 0 1 1 4.5 2.6Q12 12 12 14 M12 17h.01',
  cabinet: 'M2 21h20 M5 21V3h10v18 M15 9h5v12 M9 7h2 M9 11h2 M9 15h2',
  menu: 'M3 6h18 M3 12h18 M3 18h18',
  close: 'M6 6l12 12 M6 18L18 6',
  plus: 'M5 12h14 M12 5v14',
  arrow: 'M4 12h16 M13 5l7 7-7 7',
  edit: 'M4 16l13-13 4 4-13 13-5 1z M14 6l4 4',
  split: 'M3 4h18v16H3z M12 4v16',
  upload: 'M3 15v5h18v-5 M12 16V3 M6 9l6-6 6 6',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0 M16 16l5 5',
  mail: 'M3 5h18v14H3z M3 6l9 7 9-7',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v3',
  eye: 'M2 12Q12-4 22 12 12 28 2 12z M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  hidden: 'M3 3l18 18 M9 5.8Q16 3 22 12l-3 4 M5 8l-3 4q6 9 14 6 M10 10a3 3 0 0 0 4 4',
  logout: 'M10 4H4v16h6 M10 12h11 M16 7l5 5-5 5',
  up: 'M3 17l6-6 4 4 8-10 M14 5h7v7',
  down: 'M3 7l6 6 4-4 8 10 M14 19h7v-7',
  bank: 'M2 9l10-6 10 6z M5 12v6 M12 12v6 M19 12v6 M2 21h20',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 6v6l4 2',
  check: 'M5 12l4 4L19 6',
  web: 'M3 4h18v13H3z M8 21h8 M12 17v4',
};

export function icon(name) {
  return `<svg aria-hidden="true" class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}

// Exemple décoratif du parcours facture → écriture, sans données du cabinet.
export function invoicePreview() {
  return `<div class="invoice-preview" aria-hidden="true">
    <div class="sample-page">
      <div class="sample-brand">${icon('cabinet')} Facture</div>
      <div class="sample-lines"></div>
      <div class="sample-total">Total TTC <b>1 428,000 DT</b></div>
    </div>
    <div class="sample-ledger">
      <strong>${icon('journal')} Écriture comptable</strong>
      <div><span>Compte</span><span>Débit</span><span>Crédit</span></div>
      <div><span>607</span><b>1 200,000</b><span>—</span></div>
      <div><span>4366</span><b>228,000</b><span>—</span></div>
      <div><span>401</span><span>—</span><b>1 428,000</b></div>
    </div>
    <div class="sample-result">${icon('check')} Écriture équilibrée</div>
  </div>`;
}
