// Recadrage automatique d'une photo de document : on repère la feuille (zone claire et peu
// colorée sur un fond plus sombre), on prend ses 4 coins et on redresse la perspective.
// Si la feuille n'est pas trouvée avec assez de certitude, la photo reste telle quelle.

const SMALL = 256; // largeur de l'image réduite utilisée pour la détection

/**
 * @param {CanvasImageSource} source image, bitmap ou vidéo
 * @param {number} sw largeur de la source
 * @param {number} sh hauteur de la source
 * @returns {{quad:{x:number,y:number}[], full:boolean}|null} coins (haut-gauche, haut-droit,
 *   bas-droit, bas-gauche) en pixels de la source ; full = la feuille occupe déjà toute l'image
 */
export function detectQuad(source, sw, sh) {
  if (!sw || !sh) return null;
  const w = SMALL;
  const h = Math.max(8, Math.round((sh / sw) * SMALL));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;

  // « Papier » : clair et peu saturé.
  const paper = new Uint8Array(n);
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const v = Math.max(0, Math.min(255, Math.round((r * 0.3 + g * 0.59 + b * 0.11) - (mx - mn) * 1.2)));
    paper[i] = v;
    hist[v]++;
  }
  const t = otsu(hist, n);
  let mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = paper[i] > t ? 1 : 0;
  // Fermeture : le texte et les tableaux ne doivent pas trouer la feuille.
  mask = erode(dilate(mask, w, h, 3), w, h, 3);

  const comp = largestComponent(mask, w, h);
  if (!comp) return null;
  const frac = comp.area / n;
  if (frac < 0.12) return null;

  // Coins : extrêmes de x+y et x−y.
  let tl = null, br = null, tr = null, bl = null;
  for (let k = 0; k < comp.pixels.length; k++) {
    const i = comp.pixels[k];
    const x = i % w, y = (i - x) / w;
    const s = x + y, d = x - y;
    if (!tl || s < tl.s) tl = { x, y, s };
    if (!br || s > br.s) br = { x, y, s };
    if (!tr || d > tr.d) tr = { x, y, d };
    if (!bl || d < bl.d) bl = { x, y, d };
  }
  const quad = [tl, tr, br, bl].map((p) => ({ x: p.x, y: p.y }));
  if (!convex(quad)) return null;
  const qa = polyArea(quad);
  if (qa < n * 0.1) return null;
  // La zone trouvée doit bien remplir le quadrilatère (une feuille, pas une forme quelconque).
  const fill = comp.area / qa;
  if (fill < 0.82 || fill > 1.2) return null;
  const full = frac > 0.93 && quad.every((p) => (p.x < w * 0.04 || p.x > w * 0.96) && (p.y < h * 0.04 || p.y > h * 0.96));
  // Un pixel réduit vaut plusieurs pixels de la source : on garde le bord de la feuille.
  const k = sw / w;
  const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) / 4;
  const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) / 4;
  return {
    full,
    quad: quad.map((p) => {
      const dx = p.x - cx, dy = p.y - cy, len = Math.hypot(dx, dy) || 1;
      return { x: clamp((p.x + (dx / len) * 0.8 + 0.5) * k, 0, sw), y: clamp((p.y + (dy / len) * 0.8 + 0.5) * (sh / h), 0, sh) };
    }),
  };
}

/**
 * Redresse le quadrilatère `quad` de la source en un rectangle (côté max `maxSide`).
 * @returns {HTMLCanvasElement}
 */
export function warpQuad(source, sw, sh, quad, maxSide = 2200) {
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  let ow = Math.max(dist(quad[0], quad[1]), dist(quad[3], quad[2]));
  let oh = Math.max(dist(quad[0], quad[3]), dist(quad[1], quad[2]));
  const scaleOut = Math.min(1, maxSide / Math.max(ow, oh));
  ow = Math.max(1, Math.round(ow * scaleOut));
  oh = Math.max(1, Math.round(oh * scaleOut));

  // Source réduite juste ce qu'il faut (mémoire du téléphone).
  const ks = Math.min(1, (Math.max(ow, oh) * 1.25) / Math.max(sw, sh));
  const srcW = Math.max(1, Math.round(sw * ks)), srcH = Math.max(1, Math.round(sh * ks));
  const sc = document.createElement('canvas');
  sc.width = srcW;
  sc.height = srcH;
  const sctx = sc.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(source, 0, 0, srcW, srcH);
  const src = sctx.getImageData(0, 0, srcW, srcH).data;
  const q = quad.map((p) => ({ x: p.x * ks, y: p.y * ks }));

  const H = homography([{ x: 0, y: 0 }, { x: ow - 1, y: 0 }, { x: ow - 1, y: oh - 1 }, { x: 0, y: oh - 1 }], q);
  const out = document.createElement('canvas');
  out.width = ow;
  out.height = oh;
  const octx = out.getContext('2d');
  const img = octx.createImageData(ow, oh);
  const d = img.data;
  const [a, b, c, dd, e, f, g, hh] = H;
  for (let v = 0; v < oh; v++) {
    for (let u = 0; u < ow; u++) {
      const den = g * u + hh * v + 1;
      let x = (a * u + b * v + c) / den;
      let y = (dd * u + e * v + f) / den;
      x = x < 0 ? 0 : x > srcW - 1.001 ? srcW - 1.001 : x;
      y = y < 0 ? 0 : y > srcH - 1.001 ? srcH - 1.001 : y;
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
      const i00 = (y0 * srcW + x0) * 4, i10 = i00 + 4, i01 = i00 + srcW * 4, i11 = i01 + 4;
      const o = (v * ow + u) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = src[i00 + ch] + (src[i10 + ch] - src[i00 + ch]) * fx;
        const bot = src[i01 + ch] + (src[i11 + ch] - src[i01 + ch]) * fx;
        d[o + ch] = top + (bot - top) * fy;
      }
      d[o + 3] = 255;
    }
  }
  octx.putImageData(img, 0, 0);
  return out;
}

/**
 * Photo → photo recadrée et redressée (JPEG), ou null si la feuille n'est pas trouvée.
 * @param {Blob} blob
 */
export async function autoCrop(blob, maxSide = 2200) {
  let bmp;
  try {
    bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    return null;
  }
  try {
    const det = detectQuad(bmp, bmp.width, bmp.height);
    if (!det || det.full) return null;
    const canvas = warpQuad(bmp, bmp.width, bmp.height, det.quad, maxSide);
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  } finally {
    bmp.close?.();
  }
}

// --- outils ---------------------------------------------------------------------------

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function otsu(hist, total) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; t = i; }
  }
  return t;
}

function boxMax(mask, w, h, r, want) {
  // want = 1 : dilatation (un voisin à 1 suffit) ; want = 0 : érosion (un voisin à 0 suffit).
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let hit = !want;
      for (let k = -r; k <= r; k++) {
        const xx = x + k;
        if (xx < 0 || xx >= w) continue;
        if (mask[y * w + xx] === want) { hit = want; break; }
      }
      tmp[y * w + x] = hit ? 1 : 0;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let hit = !want;
      for (let k = -r; k <= r; k++) {
        const yy = y + k;
        if (yy < 0 || yy >= h) continue;
        if (tmp[yy * w + x] === want) { hit = want; break; }
      }
      out[y * w + x] = hit ? 1 : 0;
    }
  }
  return out;
}
const dilate = (m, w, h, r) => boxMax(m, w, h, r, 1);
const erode = (m, w, h, r) => boxMax(m, w, h, r, 0);

function largestComponent(mask, w, h) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let best = null;
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || seen[s]) continue;
    let top = 0;
    stack[top++] = s;
    seen[s] = 1;
    const pixels = [];
    while (top) {
      const i = stack[--top];
      pixels.push(i);
      const x = i % w;
      if (x > 0 && mask[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; stack[top++] = i - 1; }
      if (x < w - 1 && mask[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; stack[top++] = i + 1; }
      if (i >= w && mask[i - w] && !seen[i - w]) { seen[i - w] = 1; stack[top++] = i - w; }
      if (i < w * (h - 1) && mask[i + w] && !seen[i + w]) { seen[i + w] = 1; stack[top++] = i + w; }
    }
    if (!best || pixels.length > best.area) best = { area: pixels.length, pixels };
  }
  return best;
}

function polyArea(p) {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const j = (i + 1) % p.length;
    a += p[i].x * p[j].y - p[j].x * p[i].y;
  }
  return Math.abs(a) / 2;
}

function convex(p) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = p[i], b = p[(i + 1) % 4], c = p[(i + 2) % 4];
    const z = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(z) < 1e-6) return false;
    const s = Math.sign(z);
    if (sign && s !== sign) return false;
    sign = s;
  }
  return true;
}

// Homographie qui envoie les points `from` sur les points `to` (4 couples).
function homography(from, to) {
  const A = [];
  const B = [];
  for (let i = 0; i < 4; i++) {
    const { x: u, y: v } = from[i];
    const { x, y } = to[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); B.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); B.push(y);
  }
  return solve(A, B);
}

function solve(A, B) {
  const n = B.length;
  const M = A.map((row, i) => [...row, B[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    [M[col], M[piv]] = [M[piv], M[col]];
    const p = M[col][col] || 1e-12;
    for (let k = col; k <= n; k++) M[col][k] /= p;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (!f) continue;
      for (let k = col; k <= n; k++) M[r][k] -= f * M[col][k];
    }
  }
  return M.map((row) => row[n]);
}
