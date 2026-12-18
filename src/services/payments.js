import { verifyPin } from '../auth.js';
import { assertNoRecentSimSwap } from './simSwap.js';
import { config } from '../config.js';
import { q, tx } from '../db.js';
import { createTxn, getTxn, lockWallet, move, systemWallet, updateTxn } from '../ledger.js';
import { checkOutgoing, lockUsers } from '../limits.js';
import { cardProcessor } from '../providers/cards/index.js';
import { listOperators } from '../providers/mobileMoney/index.js';
import { HttpError, assertAmount, assertCurrency, newId, now, parseJson, percentFee } from '../util.js';
import { resolveOperator, startCollection, startPayout } from './mobileMoney.js';
import { assertWithdrawal, parseBreakdown, splitOf } from './paymentSplit.js';
import { accountWallet } from '../accounts.js';
import { enqueueEvent } from './webhooks.js';
import { paymentWallet } from './merchantUnits.js';
import { feesOf, merchantFees } from './merchantFees.js';

export const getPayment = (id) => q.get('SELECT * FROM payments WHERE id=?', id);
const lockPayment = (id) => q.get('SELECT * FROM payments WHERE id=? FOR UPDATE', id);
const merchantOf = (p) => q.get('SELECT * FROM merchants WHERE id=?', p.merchant_id);
/**
 * Nom montré à l'acheteur : celui du service qui encaisse (sous-compte de l'entreprise), sinon celui du marchand.
 * Un paiement fait à un service ne montre jamais le nom de l'entreprise mère.
 */
export async function payeeName(p, merchant) {
  if (p.unit_id) {
    const u = await q.get('SELECT name FROM merchant_units WHERE id=?', p.unit_id);
    if (u) return u.name;
  }
  return (merchant || await merchantOf(p))?.name || '';
}

/**
 * Commande couverte par chaque paiement, pour l'historique et le détail d'opération (client et marchand) :
 * référence du paiement chez le marchand, n° de commande / de vente (order_refs), intitulé des articles
 * (libellés de breakdown) et détail envoyé par le site (details : objet, articles, HT, taxe…).
 * Jamais les montants des vendeurs.
 */
export async function orderInfoByPayment(paymentIds) {
  const ids = [...new Set(paymentIds.filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;
  const rows = await q.all(`SELECT id, reference, order_refs, breakdown, details FROM payments WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
  for (const p of rows) {
    const lines = parseJson(p.breakdown, null) || [];
    const items = lines.filter((l) => l?.label).map((l) => ({ ref: l.ref || null, label: l.label }));
    const refs = parseJson(p.order_refs, []) || [];
    const orderRefs = [...new Set([...refs, ...lines.map((l) => l?.ref).filter(Boolean)])];
    const details = parseJson(p.details, null);
    if (orderRefs.length || items.length || p.reference || details) {
      out.set(p.id, { ...(p.reference ? { reference: p.reference } : {}), order_refs: orderRefs, items, ...(details ? { details } : {}) });
    }
  }
  return out;
}

/** Ajoute `order` (voir orderInfoByPayment) aux opérations liées à un paiement. */
export async function withOrderInfo(txns) {
  const info = await orderInfoByPayment(txns.map((t) => t.payment_id));
  return txns.map((t) => (info.has(t.payment_id) ? { ...t, order: info.get(t.payment_id) } : t));
}

export function serializePayment(p) {
  return {
    id: p.id,
    object: 'payment',
    livemode: !!p.livemode,
    unit_id: p.unit_id || null, // service (sous-compte) de l'entreprise qui reçoit l'argent ; null = compte principal
    amount: p.amount,
    currency: p.currency,
    description: p.description,
    reference: p.reference,
    order_refs: parseJson(p.order_refs, []),
    breakdown: parseJson(p.breakdown, null),
    details: parseJson(p.details, null), // détail de la commande montré au client et au marchand dans Pay243
    split: splitOf(p),
    status: p.status,
    fee: p.fee,
    protection_fee: Number(p.protection_fee || 0), // part de fee versée à la protection des achats
    net: p.status === 'requires_payment' ? null : p.amount - p.fee,
    refunded_amount: p.refunded_amount,
    method: p.method,
    payer: p.payer_phone ? { phone: p.payer_phone, operator: p.payer_operator } : null,
    checkout_url: `${config.baseUrl}/checkout/${p.id}`,
    return_url: p.return_url,
    cancel_url: p.cancel_url,
    metadata: parseJson(p.metadata, {}),
    last_error: p.last_error,
    expires_at: p.expires_at,
    paid_at: p.paid_at,
    created_at: p.created_at,
  };
}

function validUrl(u, field) {
  if (u == null || u === '') return null;
  try {
    const url = new URL(u);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error();
    return url.toString();
  } catch {
    throw new HttpError(400, 'invalid_url', `${field} doit être une URL http(s) valide.`);
  }
}

const ORDER_REF_RE = /^[\w.\-/#:]{1,64}$/;
/**
 * Références du marchand couvertes par le paiement (n° de vente, de commande…) : tableau ou liste séparée
 * par des virgules, 50 au plus, sans doublon. null si le champ est absent.
 */
export function parseOrderRefs(raw) {
  if (raw == null) return null;
  const list = (Array.isArray(raw) ? raw : String(raw).split(',')).map((r) => String(r ?? '').trim()).filter(Boolean);
  const refs = [...new Set(list)];
  if (refs.length > 50) throw new HttpError(400, 'invalid_order_refs', 'order_refs : 50 références au maximum.');
  const bad = refs.find((r) => !ORDER_REF_RE.test(r));
  if (bad) throw new HttpError(400, 'invalid_order_refs', `order_refs : « ${bad.slice(0, 80)} » invalide (1 à 64 caractères : lettres, chiffres, - _ . / # :).`);
  return refs;
}

const badDetails = (msg) => new HttpError(400, 'invalid_details', `details : ${msg}`);
const detailText = (v, max, field, required = false) => {
  if (v == null || v === '') {
    if (required) throw badDetails(`${field} est obligatoire.`);
    return null;
  }
  if (typeof v !== 'string' && typeof v !== 'number') throw badDetails(`${field} doit être un texte.`);
  const s = String(v).trim().slice(0, max);
  if (!s && required) throw badDetails(`${field} est obligatoire.`);
  return s || null;
};
const detailMinor = (v, field) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw badDetails(`${field} doit être un entier ≥ 0 en unités mineures.`);
  return n;
};

/**
 * Détail de la commande envoyé par le site marchand, montré au client et au marchand dans le détail de
 * l'opération Pay243 (comme sur le reçu du site) : objet, articles, montant HT, taxe, autres informations.
 * Montants en unités mineures ; quand HT et taxe sont envoyés ensemble, HT + taxe = montant du paiement.
 * undefined : champ absent ; null : efface le détail.
 */
export function parseDetails(raw, amount) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badDetails('doit être un objet.');
  const out = {};
  const title = detailText(raw.title, 120, 'title');
  if (title) out.title = title;
  if (raw.items != null) {
    if (!Array.isArray(raw.items) || raw.items.length > 50) throw badDetails('items doit être un tableau de 50 articles au plus.');
    const items = raw.items.map((it, i) => {
      if (typeof it !== 'object' || it === null || Array.isArray(it)) throw badDetails(`items[${i}] doit être un objet.`);
      const item = { label: detailText(it.label, 120, `items[${i}].label`, true) };
      if (it.quantity != null && it.quantity !== '') {
        const qty = Number(it.quantity);
        if (!Number.isSafeInteger(qty) || qty < 1) throw badDetails(`items[${i}].quantity doit être un entier ≥ 1.`);
        item.quantity = qty;
      }
      const a = detailMinor(it.amount, `items[${i}].amount`);
      if (a != null) item.amount = a;
      const info = detailText(it.info, 120, `items[${i}].info`);
      if (info) item.info = info;
      return item;
    });
    if (items.length) out.items = items;
  }
  const subtotal = detailMinor(raw.subtotal, 'subtotal');
  const tax = detailMinor(raw.tax, 'tax');
  if (subtotal != null && subtotal > amount) throw badDetails('subtotal dépasse le montant du paiement.');
  if (tax != null && tax > amount) throw badDetails('tax dépasse le montant du paiement.');
  if (subtotal != null && tax != null && subtotal + tax !== Number(amount)) {
    throw badDetails(`subtotal + tax (${subtotal + tax}) doit être égal au montant du paiement (${amount}).`);
  }
  if (subtotal != null) out.subtotal = subtotal;
  if (tax != null) out.tax = tax;
  const taxLabel = detailText(raw.tax_label, 40, 'tax_label');
  if (taxLabel && tax != null) out.tax_label = taxLabel;
  if (raw.fields != null) {
    if (!Array.isArray(raw.fields) || raw.fields.length > 10) throw badDetails('fields doit être un tableau de 10 informations au plus.');
    const fields = raw.fields.map((f, i) => {
      if (typeof f !== 'object' || f === null || Array.isArray(f)) throw badDetails(`fields[${i}] doit être un objet { label, value }.`);
      return { label: detailText(f.label, 40, `fields[${i}].label`, true), value: detailText(f.value, 120, `fields[${i}].value`, true) };
    });
    if (fields.length) out.fields = fields;
  }
  return Object.keys(out).length ? out : null;
}

function assertMetadata(metadata) {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata) || Object.keys(metadata).length > 20) {
    throw new HttpError(400, 'invalid_metadata', 'metadata doit être un objet de 20 clés maximum.');
  }
  return metadata;
}

/**
 * Mise à jour d'un paiement par le marchand, à tout moment : rattacher ses numéros de vente (souvent connus
 * seulement après le paiement), compléter les métadonnées (fusion ; null supprime une clé), la description.
 * Le montant, la devise et le statut ne changent jamais.
 */
export async function updatePaymentInfo(p, body = {}) {
  const fields = {};
  const refs = parseOrderRefs(body.order_refs);
  if (refs) fields.order_refs = JSON.stringify(refs);
  let lines = parseBreakdown(body.breakdown, p.amount);
  if (lines) {
    // Un article remboursé dans Pay243 le reste, un vendeur payé dans Pay243 aussi (vente libérée, trace du
    // versement) : un nouvel envoi de la répartition ne peut pas l'annuler.
    const prev = parseJson(p.breakdown, null) || [];
    const refunded = new Set(prev.filter((l) => l?.refunded).map((l) => l.ref));
    const paid = new Map(prev.filter((l) => l?.payout).map((l) => [l.ref, l.payout]));
    lines = lines.map((l) => (refunded.has(l.ref) ? { ...l, refunded: true } : l))
      .map((l) => (paid.has(l.ref) ? { ...l, released: true, payout: paid.get(l.ref) } : l));
    fields.breakdown = lines.length ? JSON.stringify(lines) : null;
  }
  if (body.metadata !== undefined) {
    const merged = { ...parseJson(p.metadata, {}), ...assertMetadata(body.metadata) };
    for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
    fields.metadata = JSON.stringify(assertMetadata(merged));
  }
  if (body.description !== undefined) fields.description = String(body.description || '').slice(0, 200) || null;
  const details = parseDetails(body.details, p.amount);
  if (details !== undefined) fields.details = details ? JSON.stringify(details) : null;
  if (!Object.keys(fields).length) throw new HttpError(400, 'nothing_to_update', 'Indiquez order_refs, breakdown, details, metadata ou description.');
  await setPayment(p.id, fields);
  return getPayment(p.id);
}

/** unit : service (sous-compte) de l'entreprise qui reçoit l'argent ; null = compte principal. */
export async function createPayment(merchant, livemode, body, unit = null) {
  const amount = assertAmount(body.amount);
  const currency = assertCurrency(body.currency);
  const metadata = assertMetadata(body.metadata ?? {});
  const orderRefs = parseOrderRefs(body.order_refs);
  const lines = parseBreakdown(body.breakdown, amount);
  const details = parseDetails(body.details, amount);
  // La répartition vendeurs (place de marché) se suit sur le compte principal uniquement.
  if (unit && lines?.length) throw new HttpError(400, 'unit_split_unsupported', 'La répartition entre vendeurs (breakdown) n’est possible que sur le compte principal, pas sur un service.');
  const minutes = Math.min(Math.max(Number(body.expires_in_minutes) || config.paymentExpiryMinutes, 5), 7 * 24 * 60);
  const id = newId('pay');
  const ts = now();
  await q.run(
    `INSERT INTO payments (id, merchant_id, unit_id, livemode, amount, currency, description, reference, order_refs, breakdown, details, status, return_url, cancel_url, metadata, expires_at, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,'requires_payment',?,?,?,?,?,?)`,
    id, merchant.id, unit?.id || null, livemode ? 1 : 0, amount, currency,
    String(body.description || '').slice(0, 200) || null,
    body.reference ? String(body.reference).slice(0, 100) : null,
    orderRefs?.length ? JSON.stringify(orderRefs) : null,
    lines?.length ? JSON.stringify(lines) : null,
    details ? JSON.stringify(details) : null,
    validUrl(body.return_url, 'return_url'), validUrl(body.cancel_url, 'cancel_url'),
    JSON.stringify(metadata), new Date(Date.now() + minutes * 60e3).toISOString(), ts, ts,
  );
  return getPayment(id);
}

async function setPayment(id, fields) {
  const cols = Object.keys(fields);
  await q.run(`UPDATE payments SET ${cols.map((c) => `${c}=?`).join(',')}, updated_at=? WHERE id=?`, ...cols.map((c) => fields[c]), now(), id);
}

const NOT_PAYABLE = {
  processing: 'Un paiement est déjà en attente de confirmation sur le téléphone du client.',
  succeeded: 'Ce paiement a déjà été effectué.',
  refunded: 'Ce paiement a déjà été effectué.',
  partially_refunded: 'Ce paiement a déjà été effectué.',
  canceled: 'Ce paiement a été annulé par le marchand.',
  expired: 'Ce lien de paiement a expiré.',
};

async function assertPayable(p) {
  if (!p) throw new HttpError(404, 'payment_not_found', 'Paiement introuvable.');
  if (p.status === 'requires_payment' && p.expires_at < now()) {
    await q.run("UPDATE payments SET status='expired', updated_at=? WHERE id=? AND status='requires_payment'", now(), p.id);
    throw new HttpError(410, 'payment_expired', 'Ce lien de paiement a expiré.');
  }
  if (p.status !== 'requires_payment') {
    throw new HttpError(409, 'payment_not_payable', NOT_PAYABLE[p.status] || `Paiement non payable (statut : ${p.status}).`);
  }
}

/**
 * Passe atomiquement le paiement de requires_payment à processing. Une seule requête gagne, même si deux
 * clients (ou deux serveurs) tentent de payer le même lien au même instant.
 */
async function claimPayment(p, fields) {
  const cols = Object.keys(fields);
  const r = await q.run(
    `UPDATE payments SET status='processing', ${cols.map((c) => `${c}=?`).join(',')}, updated_at=?
      WHERE id=? AND status='requires_payment' AND expires_at >= ?`,
    ...cols.map((c) => fields[c]), now(), p.id, now(),
  );
  if (!r.changes) {
    await assertPayable(await getPayment(p.id));
    throw new HttpError(409, 'payment_not_payable', NOT_PAYABLE.processing);
  }
}

/**
 * Protection des achats : payée par l'acheteur connecté à son compte Pay243, en plus du prix, au taux du marchand
 * (son réglage propre, sinon celui de la plateforme). Un payeur sans compte (Mobile Money ou carte en invité)
 * n'est pas couvert et ne paie rien de plus.
 */
export const protectionFor = (amount, user, merchant) => (user && config.fees.protectionEnabled !== false ? percentFee(Number(amount), feesOf(merchant).protection_percent) : 0);

/**
 * Crédite le marchand (montant du paiement), prélève sa commission, verse la protection payée par l'acheteur
 * au fonds qui rembourse les acheteurs (protection_fund), notifie. txn.amount = prix + protection.
 */
export async function settlePayment(paymentId, txn) {
  return tx(async () => {
    const p = await lockPayment(paymentId);
    if (['succeeded', 'refunded', 'partially_refunded'].includes(p.status)) {
      throw new HttpError(409, 'already_paid', `Paiement ${p.id} déjà réglé : encaissement ${txn.id} à rembourser au payeur.`);
    }
    const merchantWallet = await paymentWallet(p);
    const fee = percentFee(p.amount, (await merchantFees(p.merchant_id)).merchant_percent); // commission propre au marchand, sinon celle de la plateforme
    const protection = Math.max(0, Number(txn.amount) - Number(p.amount));
    await move(txn.id, txn.from_wallet, merchantWallet.id, Number(p.amount));
    await move(txn.id, txn.from_wallet, (await systemWallet('protection_fund', p.currency)).id, protection);
    await move(txn.id, merchantWallet.id, (await systemWallet('fees', p.currency)).id, fee);
    await updateTxn(txn.id, { status: 'succeeded', fee, to_wallet: merchantWallet.id });
    await setPayment(p.id, { status: 'succeeded', fee, protection_fee: protection, txn_id: txn.id, method: txn.method, paid_at: now(), last_error: null });
    await enqueueEvent(p.merchant_id, 'payment.succeeded', serializePayment(await getPayment(p.id)));
  });
}

export async function onPaymentCollectionFailed(paymentId, reason) {
  const r = await q.run("UPDATE payments SET status='requires_payment', last_error=?, updated_at=? WHERE id=? AND status='processing'",
    reason || 'Paiement refusé', now(), paymentId);
  if (!r.changes) return;
  const p = await getPayment(paymentId);
  await enqueueEvent(p.merchant_id, 'payment.failed', serializePayment(p));
}

// ---------------- Moyens de paiement du checkout ----------------

/** Paiement avec le solde du wallet Pay243 du client. */
export async function payWithWallet(paymentId, user, pin) {
  const p0 = await getPayment(paymentId);
  await assertPayable(p0);
  const merchant = await merchantOf(p0);
  if (merchant.owner_user_id === user.id) throw new HttpError(400, 'self_payment', 'Vous ne pouvez pas payer votre propre boutique.');
  await verifyPin(user, pin);
  await assertNoRecentSimSwap(user, 'payment');
  return tx(async () => {
    const p = await lockPayment(paymentId); // revérifié sous verrou
    await assertPayable(p);
    await lockUsers(user.id);
    const protection = protectionFor(p.amount, user, merchant);
    const total = Number(p.amount) + protection;
    await checkOutgoing(user, p.currency, total);
    const w = await lockWallet((await accountWallet(user, p.currency)).id);
    if (w.balance < total) {
      throw new HttpError(402, 'insufficient_funds', `Solde ${p.currency} insuffisant. Rechargez votre wallet via Mobile Money ou carte.`);
    }
    // Payeur entreprise : le paiement part de son compte marchand (plafond du titulaire, argent des vendeurs réservé).
    const business = w.owner_type === 'merchant';
    if (business) await assertWithdrawal(w.owner_id, p.currency, total, 'platform_revenue', Number(w.balance));
    const payee = await payeeName(p, merchant);
    const txn = await createTxn({
      type: 'payment', status: 'pending', amount: total, currency: p.currency, method: 'wallet',
      from_wallet: w.id, to_wallet: (await paymentWallet(p)).id,
      merchant_id: p.merchant_id, payment_id: p.id,
      description: p.description || `Paiement ${payee}`, metadata: { counterparty: payee, protection_fee: protection, ...(business ? { initiated_by: user.id } : {}) },
    });
    await setPayment(p.id, { customer_user_id: user.id });
    await settlePayment(p.id, txn);
    return getPayment(p.id);
  });
}

/** Paiement direct Mobile Money (client sans compte Pay243). Résultat asynchrone. */
export async function payWithMobileMoney(paymentId, phone, operator, user = null) {
  const p = await getPayment(paymentId);
  await assertPayable(p);
  const r = resolveOperator(phone, operator);
  const merchant = await merchantOf(p);
  const protection = protectionFor(p.amount, user, merchant);
  await claimPayment(p, { payer_phone: r.phone, payer_operator: r.operator, customer_user_id: user?.id || null, last_error: null });
  const payee = await payeeName(p, merchant);
  let txn;
  try {
    txn = await startCollection({
      type: 'payment', phone: r.phone, operator: r.operator, amount: Number(p.amount) + protection, currency: p.currency,
      toWalletId: (await paymentWallet(p)).id,
      paymentId: p.id, merchantId: p.merchant_id,
      description: p.description || `Paiement ${payee}`, metadata: { counterparty: payee, protection_fee: protection },
    });
  } catch (e) {
    if (e.code !== 'provider_error') await onPaymentCollectionFailed(p.id, e.message); // erreur avant l'envoi : on libère
    throw e;
  }
  return { payment: await getPayment(p.id), txn };
}

/** Paiement par carte : carte enregistrée (client connecté + PIN) ou jeton à usage unique (invité). */
export async function payWithCard(paymentId, { user, cardId, token, pin }) {
  const p = await getPayment(paymentId);
  await assertPayable(p);
  let cardToken = token;
  if (cardId) {
    if (!user) throw new HttpError(401, 'unauthorized', 'Connectez-vous pour utiliser une carte enregistrée.');
    await verifyPin(user, pin);
    const card = await q.get('SELECT * FROM cards WHERE id=? AND user_id=?', cardId, user.id);
    if (!card) throw new HttpError(404, 'card_not_found', 'Carte introuvable.');
    cardToken = card.provider_token;
  }
  if (!cardToken) throw new HttpError(400, 'missing_card', 'Fournissez card_id (carte enregistrée) ou token (jeton de carte).');
  const merchant = await merchantOf(p);
  const protection = protectionFor(p.amount, user, merchant);
  const total = Number(p.amount) + protection;
  await claimPayment(p, { customer_user_id: user?.id || null, last_error: null });
  const payee = await payeeName(p, merchant);
  const txn = await createTxn({
    type: 'payment', status: 'pending', amount: total, currency: p.currency, method: 'card',
    from_wallet: (await systemWallet('float_card', p.currency)).id,
    to_wallet: (await paymentWallet(p)).id,
    merchant_id: p.merchant_id, payment_id: p.id, provider: cardProcessor().name,
    description: p.description || `Paiement ${payee}`, metadata: { counterparty: payee, protection_fee: protection },
  });
  let res;
  try {
    res = await cardProcessor().charge({ token: cardToken, amount: total, currency: p.currency, txnId: txn.id, description: p.description });
  } catch (e) {
    res = { status: 'failed', reason: e.message };
  }
  if (res.status !== 'succeeded') {
    await updateTxn(txn.id, { status: 'failed', failure_reason: res.reason });
    await onPaymentCollectionFailed(p.id, res.reason);
    throw new HttpError(402, 'card_declined', res.reason || 'Carte refusée.');
  }
  await tx(async () => {
    await updateTxn(txn.id, { provider_ref: res.providerRef });
    await setPayment(p.id, { card_token: cardToken });
    await settlePayment(p.id, await getTxn(txn.id));
  });
  return getPayment(p.id);
}

// ---------------- Remboursements & annulation ----------------

function refundObject(txn, p) {
  const m = parseJson(txn.metadata, {});
  return {
    id: txn.id, object: 'refund', payment_id: p.id, amount: txn.amount, currency: txn.currency, status: txn.status, method: p.method,
    reason: m.reason || null, order_ref: m.order_ref || null, created_at: txn.created_at,
  };
}

/** Marque (ou démarque) comme remboursée la ligne `ref` de la répartition du paiement (remboursement par article). */
async function markLineRefunded(paymentId, ref, refunded) {
  if (!ref) return;
  const p = await getPayment(paymentId);
  const lines = parseJson(p?.breakdown, null);
  if (!Array.isArray(lines)) return;
  const next = lines.map((l) => (l.ref === ref ? { ...l, refunded } : l));
  await q.run('UPDATE payments SET breakdown=?, updated_at=? WHERE id=?', JSON.stringify(next), now(), paymentId);
}

/**
 * Réserve atomiquement le montant à rembourser (le total remboursé ne peut jamais dépasser le montant payé,
 * même avec des demandes simultanées sur plusieurs serveurs).
 */
async function reserveRefund(p, amount) {
  const r = await q.run(
    `UPDATE payments SET refunded_amount = refunded_amount + ?,
            status = CASE WHEN refunded_amount + ? >= amount THEN 'refunded' ELSE 'partially_refunded' END,
            updated_at = ?
      WHERE id = ? AND status IN ('succeeded','partially_refunded') AND refunded_amount + ? <= amount`,
    amount, amount, now(), p.id, amount,
  );
  if (!r.changes) {
    const fresh = await getPayment(p.id);
    throw new HttpError(400, 'amount_too_large', `Montant remboursable restant : ${fresh.amount - fresh.refunded_amount}.`);
  }
}

async function releaseRefund(paymentId, amount) {
  await q.run(
    `UPDATE payments SET refunded_amount = GREATEST(refunded_amount - ?, 0),
            status = CASE WHEN GREATEST(refunded_amount - ?, 0) = 0 THEN 'succeeded' ELSE 'partially_refunded' END,
            updated_at = ?
      WHERE id = ?`,
    amount, amount, now(), paymentId,
  );
}

/**
 * Remboursement d'un paiement, total ou partiel. opts.ref : rembourse un article de la répartition (ligne de breakdown) ;
 * le montant vaut alors par défaut celui de l'article et la ligne est marquée remboursée. opts.by : utilisateur à l'origine
 * (remboursement depuis l'app), gardé dans la trace de l'opération.
 */
export async function refundPayment(paymentId, merchant, rawAmount, reason, opts = {}) {
  const p = await getPayment(paymentId);
  if (!p || p.merchant_id !== merchant.id) throw new HttpError(404, 'payment_not_found', 'Paiement introuvable.');
  if (!['succeeded', 'partially_refunded'].includes(p.status)) {
    throw new HttpError(409, 'not_refundable', `Seul un paiement réussi peut être remboursé (statut : ${p.status}).`);
  }
  const remaining = p.amount - p.refunded_amount;
  let line = null;
  if (opts.ref != null && opts.ref !== '') {
    line = (parseJson(p.breakdown, null) || []).find((l) => l.ref === String(opts.ref));
    if (!line) throw new HttpError(404, 'line_not_found', 'Article introuvable dans ce paiement.', { field: 'ref' });
    if (line.refunded) throw new HttpError(409, 'line_already_refunded', 'Cet article est déjà remboursé.', { field: 'ref' });
    if (line.payout) throw new HttpError(409, 'seller_already_paid', 'Le vendeur de cet article a déjà été payé : remboursez l’acheteur par un montant partiel, après accord avec le vendeur.', { field: 'ref' });
  }
  const amount = rawAmount == null || rawAmount === '' ? (line ? Math.min(Number(line.amount), remaining) : remaining) : assertAmount(rawAmount);
  if (amount > remaining) throw new HttpError(400, 'amount_too_large', `Montant remboursable restant : ${remaining}.`, { field: 'amount' });
  if (line && amount > Number(line.amount)) throw new HttpError(400, 'amount_too_large', `Montant de l'article : ${line.amount}.`, { field: 'amount' });
  const mWallet = await paymentWallet(p);
  if (mWallet.balance < amount) throw new HttpError(402, 'insufficient_funds', 'Solde marchand insuffisant pour ce remboursement.', { field: 'amount' });
  const payee = await payeeName(p, merchant); // l'acheteur voit le service qui l'a remboursé, jamais l'entreprise mère
  const why = reason ? String(reason).trim().slice(0, 140) : '';
  const description = `Remboursement ${payee}${why ? ` — ${why.slice(0, 80)}` : ''}`;
  const meta = { counterparty: payee, ...(why ? { reason: why } : {}), ...(line ? { order_ref: line.ref } : {}), ...(opts.by ? { initiated_by: opts.by } : {}) };

  if (p.method === 'wallet') {
    return tx(async () => {
      await reserveRefund(p, amount);
      await markLineRefunded(p.id, line?.ref, true);
      const customer = await q.get('SELECT id, account_type FROM users WHERE id=?', p.customer_user_id);
      const to = await accountWallet(customer, p.currency);
      const t = await createTxn({ type: 'refund', status: 'succeeded', amount, currency: p.currency, method: 'wallet', from_wallet: mWallet.id, to_wallet: to.id, merchant_id: merchant.id, payment_id: p.id, description, metadata: meta });
      await move(t.id, mWallet.id, to.id, amount); // solde insuffisant -> tout est annulé, réservation comprise
      await enqueueEvent(merchant.id, 'payment.refunded', { ...serializePayment(await getPayment(p.id)), refund: refundObject(t, p) });
      return refundObject(t, p);
    });
  }

  if (p.method === 'card') {
    const floatCard = await systemWallet('float_card', p.currency);
    const t = await tx(async () => {
      await reserveRefund(p, amount);
      await markLineRefunded(p.id, line?.ref, true);
      const created = await createTxn({ type: 'refund', status: 'pending', amount, currency: p.currency, method: 'card', from_wallet: mWallet.id, to_wallet: floatCard.id, merchant_id: merchant.id, payment_id: p.id, description, metadata: meta });
      await move(created.id, mWallet.id, floatCard.id, amount);
      return created;
    });
    const original = await getTxn(p.txn_id);
    let res;
    try {
      res = await cardProcessor().refund({ providerRef: original?.provider_ref, amount, currency: p.currency });
    } catch (e) {
      res = { status: 'failed', reason: e.message };
    }
    if (res.status !== 'succeeded') {
      await tx(async () => {
        await move(t.id, floatCard.id, mWallet.id, amount);
        await releaseRefund(p.id, amount);
        await markLineRefunded(p.id, line?.ref, false);
        await updateTxn(t.id, { status: 'failed', failure_reason: res.reason || 'Refus du processeur' });
      });
      throw new HttpError(502, 'refund_failed', res.reason || 'Le processeur a refusé le remboursement.');
    }
    return tx(async () => {
      await updateTxn(t.id, { status: 'succeeded', provider_ref: res.providerRef });
      const done = await getTxn(t.id);
      await enqueueEvent(merchant.id, 'payment.refunded', { ...serializePayment(await getPayment(p.id)), refund: refundObject(done, p) });
      return refundObject(done, p);
    });
  }

  // Mobile Money : décaissement vers le numéro payeur ; le montant est réservé dès maintenant.
  await reserveRefund(p, amount);
  await markLineRefunded(p.id, line?.ref, true);
  let t;
  try {
    t = await startPayout({
      type: 'refund', fromWalletId: mWallet.id, phone: p.payer_phone, operator: p.payer_operator,
      amount, currency: p.currency, merchantId: merchant.id, paymentId: p.id, description, metadata: meta,
    });
  } catch (e) {
    // provider_error : l'échec a déjà été dénoué (réservation libérée par onRefundPayoutResult).
    if (e.code !== 'provider_error') { await releaseRefund(p.id, amount); await markLineRefunded(p.id, line?.ref, false); }
    throw e;
  }
  return refundObject(t, p);
}

/** Dénouement d'un remboursement Mobile Money. */
export async function onRefundPayoutResult(txn, status, reason) {
  const p = await getPayment(txn.payment_id);
  if (!p) return;
  const refund = refundObject(await getTxn(txn.id), p);
  if (status === 'succeeded') {
    await enqueueEvent(p.merchant_id, 'payment.refunded', { ...serializePayment(p), refund });
  } else {
    await releaseRefund(p.id, txn.amount);
    await markLineRefunded(p.id, refund.order_ref, false);
    await enqueueEvent(p.merchant_id, 'refund.failed', { ...refund, failure_reason: reason });
  }
}

export async function cancelPayment(paymentId, merchant) {
  const p = await getPayment(paymentId);
  if (!p || p.merchant_id !== merchant.id) throw new HttpError(404, 'payment_not_found', 'Paiement introuvable.');
  const r = await q.run("UPDATE payments SET status='canceled', updated_at=? WHERE id=? AND status='requires_payment'", now(), p.id);
  if (!r.changes) {
    const fresh = await getPayment(p.id);
    throw new HttpError(409, 'not_cancelable', `Impossible d'annuler un paiement au statut "${fresh.status}".`);
  }
  const done = await getPayment(p.id);
  await enqueueEvent(merchant.id, 'payment.canceled', serializePayment(done));
  return done;
}

/** Vue publique pour la page de paiement hébergée (aucune donnée sensible). */
export async function publicCheckoutView(p) {
  if (!p) throw new HttpError(404, 'payment_not_found', 'Paiement introuvable.');
  if (p.status === 'requires_payment' && p.expires_at < now()) {
    await q.run("UPDATE payments SET status='expired', updated_at=? WHERE id=? AND status='requires_payment'", now(), p.id);
    p = await getPayment(p.id);
  }
  const m = await merchantOf(p);
  return {
    id: p.id,
    merchant: { name: await payeeName(p, m) }, // service qui encaisse, sinon le marchand
    amount: p.amount,
    currency: p.currency,
    description: p.description,
    status: p.status,
    last_error: p.last_error,
    expires_at: p.expires_at,
    return_url: p.return_url,
    cancel_url: p.cancel_url,
    livemode: !!p.livemode,
    sandbox: config.mode !== 'live',
    operators: listOperators().map(({ id, label }) => ({ id, label })),
  };
}
