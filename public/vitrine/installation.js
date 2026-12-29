import { glyph } from './visuals.js';

// « Comment installer EasyCompta sur votre PC » : vraies fenêtres de l'installateur, avec des
// flèches numérotées. Repères en pixels de la capture (993 × 638) : cadre [x, y, largeur,
// hauteur], départ de la flèche [x, y] et, au besoin, sa pointe.
const W = 993, H = 638;
const NEXT = [640, 571, 166, 54];
const steps = [
  ['Lancez l’installateur', 'Double-cliquez sur le fichier <b>EasyCompta-Setup</b> reçu avec votre licence, puis cliquez sur <b>Suivant</b>.',
    [[NEXT, [560, 470]]]],
  ['Gardez le dossier proposé', 'C’est l’emplacement du programme <b>(1)</b>. Laissez-le tel quel et cliquez sur <b>Suivant (2)</b>.',
    [[[68, 366, 644, 48], [500, 250]], [NEXT, [560, 490]]]],
  ['Choisissez où ranger vos données', 'Votre comptabilité <b>(1)</b> et ses sauvegardes quotidiennes <b>(2)</b>. Pour les sauvegardes, préférez un disque externe ou une clé USB. Puis <b>Suivant (3)</b>.',
    [[[38, 197, 700, 50], [660, 222], [325, 222]], [[38, 369, 700, 50], [660, 394], [366, 394]], [NEXT, [560, 490]]]],
  ['Collez votre clé de licence', 'Collez la clé reçue <b>(1)</b> ou ouvrez le fichier licence <b>(2)</b>, puis cliquez sur <b>Installer (3)</b>. Internet est nécessaire à cette étape.',
    [[[38, 237, 914, 51], [870, 262], [600, 262]], [[38, 289, 419, 57], [600, 345]], [NEXT, [560, 490]]]],
  ['Terminez l’installation', 'Laissez <b>Ouvrir EasyCompta maintenant</b> coché <b>(1)</b> et cliquez sur <b>Fermer (2)</b>. L’icône EasyCompta est sur votre bureau.',
    [[[352, 254, 350, 40], [800, 370]], [NEXT, [560, 480]]]],
  ['Connectez-vous', 'Saisissez l’e-mail et le mot de passe fournis avec votre licence <b>(1)</b>, puis cliquez sur <b>Se connecter (2)</b>.',
    [[[547, 226, 404, 168], [440, 258], [538, 258]], [[547, 408, 404, 66], [440, 441], [538, 441]]]],
];

// Point du cadre le plus proche du départ : la flèche s'arrête à son bord.
const edge = ([x, y, w, h], [a, b]) => {
  const pad = 9, cx = Math.min(Math.max(a, x + w * .15), x + w * .85), cy = Math.min(Math.max(b, y + h * .3), y + h * .7);
  if (b < y) return [cx, y - pad];
  if (b > y + h) return [cx, y + h + pad];
  return a < x ? [x - pad, cy] : [x + w + pad, cy];
};
const arrow = ([box, from, tip], n) => {
  const [x, y, w, h] = box, [tx, ty] = tip || edge(box, from), angle = Math.atan2(ty - from[1], tx - from[0]);
  const p = (d, turn) => `${(tx - Math.cos(angle + turn) * d).toFixed(1)} ${(ty - Math.sin(angle + turn) * d).toFixed(1)}`;
  const line = `M${from[0]} ${from[1]}L${p(16, 0)}`, head = `M${tx.toFixed(1)} ${ty.toFixed(1)}L${p(34, .5)}L${p(34, -.5)}Z`;
  return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/><path class="halo" d="${line}"/><path class="halo" d="${head}"/><path d="${line}"/><path class="head" d="${head}"/>
    <circle cx="${from[0]}" cy="${from[1]}" r="27"/><text x="${from[0]}" y="${from[1] + 11}">${n}</text>`;
};
const picture = ([title, , marks], i) => `<span class="shotImage"><img src="/vitrine/installation/etape-${i + 1}.webp" width="${W}" height="${H}" loading="lazy" alt="Étape ${i + 1} : ${title}">
  <svg viewBox="0 0 ${W} ${H}" aria-hidden="true">${marks.map((m, k) => arrow(m, k + 1)).join('')}</svg></span>`;

export function mountInstall(root) {
  root.innerHTML = steps.map((s, i) => `<li><button class="shot" data-shot="${i}" aria-label="Agrandir l’image : ${s[0]}">${picture(s, i)}</button>
    <div class="shotText"><span>${i + 1}</span><div><h3>${s[0]}</h3><p>${s[1]}</p></div></div></li>`).join('');
  const box = document.createElement('dialog');
  box.id = 'shotViewer';
  box.setAttribute('aria-labelledby', 'shotTitle');
  document.body.append(box);
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-shot]');
    if (!b) return;
    const i = Number(b.dataset.shot);
    box.innerHTML = `<div class="dialogTop"><b id="shotTitle">${i + 1}. ${steps[i][0]}</b><button class="circle" aria-label="Fermer">${glyph('close')}</button></div><div class="shotLarge">${picture(steps[i], i)}</div>`;
    box.showModal();
  });
  box.addEventListener('click', (e) => { if (e.target === box || e.target.closest('.circle')) box.close(); });
}
