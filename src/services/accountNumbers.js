import crypto from 'node:crypto';
import { q } from '../db.js';

/**
 * Numéro de compte lisible, montré au client et au back-office (l'identifiant technique usr_… / mch_… reste la clé interne) :
 *   AAAAMMJJ|PAY243|NNNNNNNN-R#   (utilisateur)
 *   AAAAMMJJ|MCH|NNNNNNNN-R#      (espace marchand)
 * AAAAMMJJ : date d'inscription (heure de Kinshasa, UTC+1) · NNNNNNNN : 8 chiffres aléatoires ·
 * R : rang d'enregistrement (1 pour le premier compte, 2 pour le suivant…), compté séparément pour les utilisateurs et les marchands.
 */
const KINDS = {
  user: { ext: 'PAY243', seq: 'user_account_seq' },
  merchant: { ext: 'MCH', seq: 'merchant_account_seq' },
  unit: { ext: 'SRV', seq: 'unit_account_seq' }, // service (sous-compte) d'une entreprise : AAAAMMJJ|SRV|NNNNNNNN-R#
  badge: { ext: 'BDG', seq: 'badge_number_seq' }, // badge d'accès au back-office : AAAAMMJJ|BDG|NNNNNNNN-R#
};

export const ACCOUNT_NO_RE = /^\d{8}\|(PAY243|MCH|SRV|BDG)\|\d{8}-\d+#$/;

const kinshasaDate = (d = new Date()) => new Date(d.getTime() + 3_600_000).toISOString().slice(0, 10).replace(/-/g, '');

export async function nextAccountNo(kind, at = new Date()) {
  const k = KINDS[kind];
  if (!k) throw new Error(`type de compte inconnu : ${kind}`);
  const { n } = await q.get(`SELECT nextval('${k.seq}')::bigint AS n`);
  const random = String(crypto.randomInt(0, 100_000_000)).padStart(8, '0');
  return `${kinshasaDate(at)}|${k.ext}|${random}-${Number(n)}#`;
}
