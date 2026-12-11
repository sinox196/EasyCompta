// Taux de change des factures en devise : 1 unité de devise = X dinars.
// Ordre de priorité : taux imprimé sur le document (lu par l'IA), sinon taux du
// jour de la facture d'une source publique gratuite (taux de marché, proches de
// ceux de la BCT). Le taux reste modifiable sur la page du document.

const SOURCES = [
  (cur, date) => `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${date}/v1/currencies/${cur}.json`,
  (cur, date) => `https://${date}.currency-api.pages.dev/v1/currencies/${cur}.json`,
];
const cache = new Map();

function day(date) {
  const today = new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date > today) return 'latest';
  return date;
}

/**
 * @param {string} currency  code ISO (EUR, USD…)
 * @param {string} date      AAAA-MM-JJ
 * @returns {Promise<{rate:number, date:string, source:string}|null>}
 */
export async function fetchRate(currency, date) {
  const cur = String(currency || '').trim().toLowerCase();
  if (!/^[a-z]{3}$/.test(cur) || process.env.FX_DISABLED === '1') return null;
  const d = day(date);
  const key = `${cur}:${d}`;
  if (cache.has(key)) return cache.get(key);
  for (const url of SOURCES) {
    try {
      const res = await fetch(url(cur, d), { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const json = await res.json();
      const rate = Number(json?.[cur]?.tnd);
      if (rate > 0) {
        const r = { rate: Math.round(rate * 10000) / 10000, date: json.date || d, source: 'taux de marché' };
        cache.set(key, r);
        return r;
      }
    } catch {
      // source suivante
    }
  }
  return null;
}

/** Ajoute le taux de conversion (inv.fx ou bank.fx) à un document en devise. Ne fait rien en dinars. */
export async function attachFx(extracted, isForeign) {
  if (extracted?.doc_type === 'releve_bancaire') return attachBankFx(extracted, isForeign);
  const inv = extracted?.invoice;
  if (!inv || !isForeign(inv.currency) || Number(inv.fx?.rate) > 0) return extracted;
  const currency = String(inv.currency).trim().toUpperCase();
  const printed = Number(inv.exchange_rate) || 0;
  if (printed > 0) {
    inv.fx = { currency, rate: printed, date: inv.date || '', source: 'taux indiqué sur le document' };
  } else {
    const r = await fetchRate(currency, inv.date);
    inv.fx = r ? { currency, ...r } : { currency, rate: 0, date: inv.date || '', source: '' };
  }
  return extracted;
}

// Relevé bancaire en devise : un taux par date de mouvement (bank.fx.rates), et un
// taux de repli (le plus récent trouvé) pour les dates sans cotation.
async function attachBankFx(extracted, isForeign) {
  const bank = extracted.bank;
  if (!bank || !isForeign(bank.currency) || bank.fx?.rates) return extracted;
  const currency = String(bank.currency).trim().toUpperCase();
  const dates = [...new Set((bank.transactions || []).map((t) => t.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '')))].sort();
  const rates = {};
  for (const d of dates) {
    const r = await fetchRate(currency, d);
    if (!r) break; // source injoignable : inutile d'essayer les autres dates
    rates[d] = r.rate;
  }
  const found = Object.keys(rates).sort();
  bank.fx = { currency, rates, default: found.length ? rates[found[found.length - 1]] : 0, rate: 0, source: found.length ? 'taux de marché du jour' : '' };
  return extracted;
}
