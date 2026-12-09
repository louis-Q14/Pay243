// Frais propres à un marchand (compte entreprise), réglés un par un par le super administrateur.
// Un frais non réglé suit la valeur de la plateforme (Paramètres > Change et frais), qui reste celle des comptes particuliers.
import { config } from '../config.js';
import { q } from '../db.js';
import { HttpError, parseJson } from '../util.js';

/** Frais réglables par marchand : libellé, borne haute (la même que le paramètre de la plateforme), valeur de la plateforme. */
export const MERCHANT_FEES = {
  merchant_percent: { label: 'Commission sur les paiements reçus', max: 15, platform: () => config.fees.merchantPercent },
  protection_percent: { label: 'Protection des achats (payée par l\'acheteur)', max: 10, platform: () => config.fees.protectionPercent },
  withdrawal_percent: { label: 'Frais de retrait et de versement', max: 10, platform: () => config.fees.withdrawalPercent },
  spread_percent: { label: 'Marge de change', max: 10, platform: () => config.fx.spreadPercent },
};

/** Réglages propres enregistrés sur la fiche du marchand (clés inconnues ou valeurs invalides ignorées). */
export function overridesOf(m) {
  const raw = m?.fee_overrides ? parseJson(m.fee_overrides) : null;
  const out = {};
  for (const [k, f] of Object.entries(MERCHANT_FEES)) {
    const v = raw?.[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= f.max) out[k] = v;
  }
  return out;
}

/** Frais appliqués à ce marchand : son réglage propre, sinon celui de la plateforme. */
export function feesOf(m) {
  const own = overridesOf(m);
  return Object.fromEntries(Object.entries(MERCHANT_FEES).map(([k, f]) => [k, own[k] ?? f.platform()]));
}

/** Frais appliqués au marchand `merchantId` ; sans marchand (compte particulier) : ceux de la plateforme. */
export async function merchantFees(merchantId) {
  const m = merchantId ? await q.get('SELECT fee_overrides FROM merchants WHERE id=?', merchantId) : null;
  return feesOf(m);
}

/** Détail pour le back-office, frais par frais : valeur appliquée, réglage propre (ou null), valeur de la plateforme. */
export function feeDetailOf(m) {
  const own = overridesOf(m);
  return Object.entries(MERCHANT_FEES).map(([key, f]) => ({
    key, label: f.label, max: f.max, own: own[key] ?? null, platform: f.platform(), value: own[key] ?? f.platform(),
  }));
}

/**
 * Valide un changement : { clé: nombre } règle un frais propre, { clé: null } le remet sur la valeur de la plateforme.
 * Renvoie les nouveaux réglages propres. Erreur sur un champ : details.field.
 */
export function applyFeePatch(m, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new HttpError(400, 'invalid_fees', 'Indiquez les frais à modifier.');
  const next = { ...overridesOf(m) };
  let changed = 0;
  for (const [k, v] of Object.entries(patch)) {
    const f = MERCHANT_FEES[k];
    if (!f) throw new HttpError(400, 'unknown_fee', `Frais inconnu : ${k}.`, { field: k });
    if (v === null || v === '') { delete next[k]; changed++; continue; }
    const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || n > f.max) {
      throw new HttpError(400, 'invalid_fee', `${f.label} : valeur attendue entre 0 et ${f.max} %.`, { field: k });
    }
    next[k] = Math.round(n * 1000) / 1000;
    changed++;
  }
  if (!changed) throw new HttpError(400, 'nothing_to_update', 'Aucune modification.');
  return next;
}
