// =====================================================================
//  Paiement d'un vendeur depuis un paiement reçu (place de marché, ex. SombaTeka)
// =====================================================================
// Le site marchand envoie la répartition de chaque paiement (breakdown) : une ligne par vente, avec la part du
// vendeur (seller_amount), son email (seller_email) et l'état de la vente (released = libérée, refunded).
// Le titulaire du compte entreprise verse la part du vendeur d'une vente libérée sur le compte Pay243 du vendeur,
// depuis le wallet qui a encaissé le paiement (service ou compte principal). La ligne garde la trace du versement
// (payout) ; le vendeur est prévenu par email et le site marchand par webhook (payment.seller_paid).
import { q, tx } from '../db.js';
import { accountWallet } from '../accounts.js';
import { createTxn, lockWallet, move } from '../ledger.js';
import { checkIncoming, checkOutgoing, lockUsers } from '../limits.js';
import { HttpError, formatMoney, isEmail, normalizeEmail, normalizePhone, now, parseJson } from '../util.js';
import { appUrl, notifyUser } from './notify.js';
import { assertWithdrawal } from './paymentSplit.js';
import { payeeWallet } from './merchantUnits.js';
import { serializePayment } from './payments.js';
import { enqueueEvent } from './webhooks.js';

const KEPT = ['succeeded', 'partially_refunded'];
const fieldErr = (status, code, msg, field) => new HttpError(status, code, msg, { field });

/** Compte Pay243 du vendeur : email, sinon numéro de téléphone (compte actif et vérifié). */
async function findSeller(raw) {
  const v = String(raw || '').trim();
  if (!v) throw fieldErr(400, 'recipient_required', 'Indiquez l’email ou le numéro du compte Pay243 du vendeur.', 'recipient');
  let user;
  try {
    user = isEmail(v)
      ? await q.get("SELECT * FROM users WHERE email=? AND status='active'", normalizeEmail(v))
      : await q.get("SELECT * FROM users WHERE phone=? AND status='active'", normalizePhone(v));
  } catch (e) {
    if (e instanceof HttpError) e.details = { field: 'recipient' };
    throw e;
  }
  if (!user) {
    throw fieldErr(404, 'recipient_not_found', isEmail(v)
      ? `Aucun compte Pay243 n’utilise l’adresse ${v} : demandez au vendeur de créer son compte, ou indiquez un autre identifiant.`
      : 'Aucun compte Pay243 n’utilise ce numéro.', 'recipient');
  }
  if (!user.activated_at) throw fieldErr(403, 'recipient_not_verified', 'Le compte Pay243 du vendeur n’est pas encore activé : il doit d’abord faire vérifier son identité.', 'recipient');
  return user;
}

/**
 * Verse la part du vendeur d'une vente (ligne ref de la répartition) sur son compte Pay243.
 * body : { ref, recipient? } ; le destinataire est toujours le compte Pay243 de seller_email (email envoyé par le site
 * marchand pour cette vente). recipient, s'il est saisi, doit être cet email : sinon rien n'est versé.
 */
export async function paySeller(m, owner, paymentId, body = {}) {
  const ref = String(body.ref || '');
  const p0 = await q.get('SELECT * FROM payments WHERE id=? AND merchant_id=?', String(paymentId || ''), m.id);
  if (!p0) throw new HttpError(404, 'payment_not_found', 'Paiement introuvable.');
  const line0 = (parseJson(p0.breakdown, null) || []).find((l) => l.ref === ref);
  if (!line0) throw fieldErr(404, 'line_not_found', 'Vente introuvable dans ce paiement.', 'ref');
  // Le vendeur est celui que le site marchand a déclaré pour cette vente (seller_email) : jamais un autre compte.
  const expected = line0.seller_email ? String(line0.seller_email).toLowerCase() : null;
  if (!expected) {
    throw fieldErr(409, 'seller_email_missing', 'Le site marchand n’a pas encore envoyé l’email du vendeur de cette vente : le destinataire ne peut pas être vérifié, aucun versement n’est possible. Synchronisez Pay243 depuis le site marchand, puis réessayez.', 'recipient');
  }
  const typed = String(body.recipient ?? '').trim().toLowerCase();
  if (typed && typed !== expected) {
    throw fieldErr(400, 'recipient_mismatch', 'Cet email ne correspond pas au vendeur de cette vente : le versement n’a pas été effectué.', 'recipient');
  }
  const seller = await findSeller(expected);
  const unitName = p0.unit_id ? (await q.get('SELECT name FROM merchant_units WHERE id=?', p0.unit_id))?.name : null;
  const payer = unitName || m.name;
  // Acheteur de la vente (compte Pay243 qui a payé), montré au vendeur dans la description du versement.
  const buyer = p0.customer_user_id ? (await q.get('SELECT full_name FROM users WHERE id=?', p0.customer_user_id))?.full_name || null : null;

  const result = await tx(async () => {
    const p = await q.get('SELECT * FROM payments WHERE id=? FOR UPDATE', p0.id); // un même vendeur n'est jamais payé deux fois
    if (!KEPT.includes(p.status)) throw new HttpError(409, 'not_payable', 'Ce paiement n’est plus encaissé (remboursé ou annulé) : le vendeur ne peut pas être payé.');
    const lines = parseJson(p.breakdown, null) || [];
    const line = lines.find((l) => l.ref === ref);
    if (!line) throw fieldErr(404, 'line_not_found', 'Vente introuvable dans ce paiement.', 'ref');
    // La répartition a pu changer entre-temps : le vendeur doit toujours être le même.
    if (String(line.seller_email || '').toLowerCase() !== String(seller.email || '').toLowerCase()) {
      throw fieldErr(409, 'recipient_mismatch', 'Le vendeur de cette vente a changé entre-temps : rouvrez le paiement et réessayez.', 'recipient');
    }
    if (line.payout) throw fieldErr(409, 'seller_already_paid', `Le vendeur de la vente n° ${ref} a déjà été payé.`, 'ref');
    if (line.refunded) throw fieldErr(409, 'line_refunded', `La vente n° ${ref} a été remboursée : rien à verser au vendeur.`, 'ref');
    if (!line.released) throw fieldErr(409, 'line_not_released', `La vente n° ${ref} n’est pas encore libérée par le site marchand : l’argent reste en séquestre jusqu’à la libération.`, 'ref');
    const amount = Number(line.seller_amount) || 0;
    if (amount <= 0) throw fieldErr(400, 'nothing_to_pay', 'La part du vendeur de cette vente est nulle.', 'ref');

    await lockUsers(owner.id, seller.id);
    await checkOutgoing(owner, p.currency, amount);
    await checkIncoming(seller, p.currency, amount);
    const fw = await lockWallet((await payeeWallet(m.id, p.unit_id, p.currency)).id);
    if (Number(fw.balance) < amount) throw new HttpError(402, 'insufficient_funds', `Solde ${p.currency} insuffisant sur « ${payer} » : ${formatMoney(Number(fw.balance), p.currency)} pour ${formatMoney(amount, p.currency)} à verser.`);
    if (!p.unit_id) await assertWithdrawal(m.id, p.currency, amount, 'seller_payout', Number(fw.balance));
    const to = await accountWallet(seller, p.currency);
    const label = line.label ? `${line.label} · ` : '';
    const t = await createTxn({
      type: 'payout', status: 'succeeded', amount, currency: p.currency, method: 'wallet', from_wallet: fw.id, to_wallet: to.id,
      merchant_id: m.id, payment_id: p.id,
      description: `Paiement vendeur — ${label}vente n° ${ref}${buyer ? ` — acheté par : ${buyer}` : ''}`,
      metadata: {
        counterparty: `${payer} → ${seller.full_name}`, from: payer, to: seller.email || seller.phone, ...(buyer ? { buyer } : {}),
        purpose: 'seller_payout', order_ref: ref, initiated_by: owner.id, ...(p.unit_id ? { from_unit: p.unit_id } : {}),
      },
    });
    await move(t.id, fw.id, to.id, amount);
    const payout = { txn_id: t.id, amount, currency: p.currency, paid_at: t.created_at, to: { name: seller.full_name, email: seller.email || null } };
    const next = lines.map((l) => (l.ref === ref ? { ...l, released: true, payout } : l));
    await q.run('UPDATE payments SET breakdown=?, updated_at=? WHERE id=?', JSON.stringify(next), now(), p.id);
    const fresh = await q.get('SELECT * FROM payments WHERE id=?', p.id);
    await enqueueEvent(m.id, 'payment.seller_paid', { ...serializePayment(fresh), seller_payout: { ref, label: line.label || null, ...payout } });
    return { t, payout, line };
  });

  const { t, payout, line } = result;
  const money = formatMoney(payout.amount, payout.currency);
  notifyUser(seller, 'payments', `Vous avez reçu ${money} pour la vente n° ${ref}`,
    `${payer} vous a versé ${money} pour la vente n° ${ref}${line.label ? ` (${line.label})` : ''}. Référence ${t.id}.`, {
      title: `Vous avez reçu ${money}`,
      paragraphs: [`${payer} vous a versé votre part de la vente n° ${ref}. L’argent est déjà disponible dans votre wallet Pay243.`],
      details: [
        ['Montant reçu', money],
        ['De', payer],
        ['Vente', `n° ${ref}`],
        ...(line.label ? [['Article', line.label]] : []),
        ...(buyer ? [['Acheté par', buyer]] : []),
        ['Prix de la vente', formatMoney(Number(line.amount), payout.currency)],
        ['Date', new Date(payout.paid_at).toLocaleString('fr-FR', { timeZone: seller.timezone || 'Africa/Kinshasa' })],
        ['Référence', t.id],
      ],
      cta: { label: 'Voir mon wallet', url: appUrl('/app') },
    });
  return { id: t.id, object: 'seller_payout', payment_id: p0.id, ref, amount: payout.amount, currency: payout.currency, to: payout.to, paid_at: payout.paid_at };
}
