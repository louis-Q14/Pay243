/**
 * Suivi marchand : paiements reçus, sorties (versements, remboursements), synthèse par période, export CSV.
 * Tout est filtré par marchand ; les montants restent en unités mineures.
 */
import { config } from '../config.js';
import { q } from '../db.js';
import { HttpError, parseJson } from '../util.js';
import { serializePayment } from './payments.js';
import { revenueState, splitOf } from './paymentSplit.js';
import { paymentTransferState } from './merchantUnits.js';

const PAID = ['succeeded', 'partially_refunded', 'refunded'];
const PAYMENT_STATUSES = ['requires_payment', 'processing', ...PAID, 'failed', 'canceled', 'expired'];
const METHODS = ['wallet', 'mobile_money', 'card'];
const OUT_TYPES = ['payout', 'refund'];
const TXN_STATUSES = ['pending', 'succeeded', 'failed'];

const escapeLike = (s) => String(s).replace(/[\\%_]/g, (c) => '\\' + c);
const inList = (v, allowed) => (v && allowed.includes(String(v)) ? String(v) : null);

function isoOrNull(v, field) {
  if (v == null || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new HttpError(400, 'invalid_date', `${field} : date invalide (format ISO 8601 attendu).`);
  return d.toISOString();
}

/** Période [from, to[ ; par défaut les 30 derniers jours. Bornée à 400 jours. */
export function periodOf(query) {
  const to = isoOrNull(query.to, 'to') || new Date(Date.now() + 60e3).toISOString();
  const from = isoOrNull(query.from, 'from') || new Date(Date.parse(to) - 30 * 864e5).toISOString();
  if (from >= to) throw new HttpError(400, 'invalid_period', 'La date de début doit précéder la date de fin.');
  if (Date.parse(to) - Date.parse(from) > 400 * 864e5) throw new HttpError(400, 'invalid_period', 'Période de 400 jours au maximum.');
  return { from, to };
}

function pageOf(query, max = 100) {
  const limit = Math.min(Math.max(Number(query.limit) || 25, 1), max);
  const offset = Math.max(Number(query.offset) || 0, 0);
  return { limit, offset };
}

const payerName = (p) => p.payer_name || null;

/** Paiement vu par le marchand : objet API + payeur lisible + net restant après remboursements. */
export function monitoringPayment(p) {
  const base = serializePayment(p);
  const paid = PAID.includes(p.status);
  return {
    ...base,
    payer: { ...(base.payer || {}), name: payerName(p) },
    unit: p.unit_id ? { id: p.unit_id, name: p.unit_name || null } : null, // service (sous-compte) qui a reçu l'argent
    net: paid ? Number(p.amount) - Number(p.fee) : null,
    net_after_refunds: paid ? Number(p.amount) - Number(p.fee) - Number(p.refunded_amount) : null,
  };
}

/**
 * Service filtré (sous-compte) : undefined (tous les wallets), 'main' (compte principal) ou l'identifiant
 * d'un service de CE marchand (archivé compris, pour consulter son historique). Sinon 404.
 */
async function unitScope(merchantId, raw) {
  if (raw == null || raw === '') return undefined;
  if (raw === 'main') return 'main';
  const u = await q.get('SELECT id FROM merchant_units WHERE id=? AND merchant_id=?', String(raw).slice(0, 60), merchantId);
  if (!u) throw new HttpError(404, 'unit_not_found', 'Service introuvable.');
  return u.id;
}

/** Condition SQL sur le wallet d'origine d'une opération (alias fw) : sorties d'un service ou du compte principal. */
const fromWalletScope = (unit) => (unit === 'main' ? { sql: " AND COALESCE(fw.owner_type, '') <> 'unit'", args: [] }
  : unit ? { sql: " AND fw.owner_type = 'unit' AND fw.owner_id = ?", args: [unit] } : { sql: '', args: [] });
/** Condition SQL sur le service d'un paiement (sans alias). */
const paymentScope = (unit) => (unit === 'main' ? { sql: ' AND unit_id IS NULL', args: [] }
  : unit ? { sql: ' AND unit_id = ?', args: [unit] } : { sql: '', args: [] });

function paymentFilters(merchantId, query) {
  const where = ['p.merchant_id = ?'];
  const args = [merchantId];
  const { from, to } = periodOf(query);
  // Un paiement payé compte à sa date de paiement ; les autres à leur date de création.
  where.push('COALESCE(p.paid_at, p.created_at) >= ? AND COALESCE(p.paid_at, p.created_at) < ?'); args.push(from, to);
  const status = String(query.status || '');
  if (status === 'paid') where.push(`p.status IN (${PAID.map(() => '?').join(',')})`), args.push(...PAID);
  else if (status === 'unpaid') where.push("p.status IN ('failed','canceled','expired')");
  else if (status === 'open') where.push("p.status IN ('requires_payment','processing')");
  else if (inList(status, PAYMENT_STATUSES)) where.push('p.status = ?'), args.push(status);
  const currency = inList(query.currency, config.currencies);
  if (currency) where.push('p.currency = ?'), args.push(currency);
  const method = inList(query.method, METHODS);
  if (method) where.push('p.method = ?'), args.push(method);
  // Service (sous-compte) : 'main' = compte principal, sinon l'identifiant du service.
  if (query.unit === 'main') where.push('p.unit_id IS NULL');
  else if (query.unit) where.push('p.unit_id = ?'), args.push(String(query.unit).slice(0, 60));
  const s = String(query.q || '').trim().slice(0, 100);
  if (s) {
    const like = `%${escapeLike(s)}%`;
    where.push(`(p.id = ? OR p.reference ILIKE ? OR p.order_refs ILIKE ? OR p.description ILIKE ? OR p.payer_phone LIKE ?
                 OR p.txn_id = ? OR p.metadata ILIKE ? OR u.full_name ILIKE ?)`);
    args.push(s, like, like, like, like, s, like, like);
  }
  return { sql: where.join(' AND '), args };
}

const PAYMENT_FROM = 'FROM payments p LEFT JOIN users u ON u.id = p.customer_user_id LEFT JOIN merchant_units mu ON mu.id = p.unit_id';

export async function searchPayments(merchantId, query, { max = 100 } = {}) {
  const { sql, args } = paymentFilters(merchantId, { ...query, unit: await unitScope(merchantId, query.unit) });
  const { limit, offset } = pageOf(query, max);
  const rows = await q.all(`SELECT p.*, u.full_name AS payer_name, mu.name AS unit_name ${PAYMENT_FROM} WHERE ${sql}
                            ORDER BY COALESCE(p.paid_at, p.created_at) DESC, p.id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  const totals = await q.all(`SELECT p.currency, COUNT(*)::int AS n,
                                COALESCE(SUM(CASE WHEN p.status IN ('succeeded','partially_refunded','refunded') THEN p.amount ELSE 0 END),0)::bigint AS gross,
                                COALESCE(SUM(CASE WHEN p.status IN ('succeeded','partially_refunded','refunded') THEN p.fee ELSE 0 END),0)::bigint AS fees
                              ${PAYMENT_FROM} WHERE ${sql} GROUP BY p.currency ORDER BY p.currency`, ...args);
  return {
    object: 'list',
    data: rows.map(monitoringPayment),
    total: totals.reduce((s, t) => s + t.n, 0),
    totals: totals.map((t) => ({ currency: t.currency, count: t.n, gross: Number(t.gross), fees: Number(t.fees), net: Number(t.gross) - Number(t.fees) })),
    limit, offset,
  };
}

/** Détail d'un paiement : opérations du grand livre liées (encaissement, remboursements) et webhooks envoyés. */
export async function paymentDetail(merchantId, id) {
  const p = await q.get(`SELECT p.*, u.full_name AS payer_name, mu.name AS unit_name ${PAYMENT_FROM} WHERE p.id = ? AND p.merchant_id = ?`, id, merchantId);
  if (!p) throw new HttpError(404, 'payment_not_found', 'Paiement introuvable.');
  const txns = await q.all('SELECT * FROM transactions WHERE payment_id = ? ORDER BY created_at', p.id);
  const events = await q.all(`SELECT id, type, attempts, delivered_at, last_error, created_at FROM webhook_events
                               WHERE merchant_id = ? AND payload LIKE ? ORDER BY created_at LIMIT 50`, merchantId, `%"id":"${escapeLike(p.id)}"%`);
  return {
    ...monitoringPayment(p),
    transfer: await paymentTransferState(p), // part transférable vers un autre compte de l'entreprise
    operations: txns.map((t) => ({
      // Encaissement : la protection des achats payée en plus par l'acheteur ne revient pas au marchand.
      id: t.id, type: t.type, status: t.status, amount: Number(t.amount) - (t.type === 'payment' ? Number(parseJson(t.metadata, {}).protection_fee || 0) : 0), fee: Number(t.fee), currency: t.currency,
      method: t.method, operator: t.operator, phone: t.phone,
      provider_ref: t.provider_ref && !/^mock_/.test(t.provider_ref) ? t.provider_ref : null,
      failure_reason: t.failure_reason, reason: parseJson(t.metadata, {}).reason || null, order_ref: parseJson(t.metadata, {}).order_ref || null, created_at: t.created_at, updated_at: t.updated_at,
    })),
    webhooks: events.map((e) => ({ id: e.id, type: e.type, attempts: e.attempts, delivered_at: e.delivered_at, last_error: e.last_error, created_at: e.created_at })),
  };
}

function outflowFilters(merchantId, query) {
  const where = [`t.merchant_id = ? AND t.type IN ('payout','refund')`];
  const args = [merchantId];
  const { from, to } = periodOf(query);
  where.push('t.created_at >= ? AND t.created_at < ?'); args.push(from, to);
  const type = inList(query.type, OUT_TYPES);
  if (type) where.push('t.type = ?'), args.push(type);
  const status = inList(query.status, TXN_STATUSES);
  if (status) where.push('t.status = ?'), args.push(status);
  const currency = inList(query.currency, config.currencies);
  if (currency) where.push('t.currency = ?'), args.push(currency);
  // Service : une sortie appartient au wallet dont elle part (versement, retrait ou remboursement depuis ce service).
  const scope = fromWalletScope(query.unit);
  if (scope.sql) where.push(scope.sql.replace(/^ AND /, '')), args.push(...scope.args);
  const s = String(query.q || '').trim().slice(0, 100);
  if (s) {
    const like = `%${escapeLike(s)}%`;
    where.push('(t.id = ? OR t.payment_id = ? OR t.phone LIKE ? OR t.provider_ref = ? OR t.description ILIKE ? OR p.reference ILIKE ? OR p.order_refs ILIKE ?)');
    args.push(s, s, like, s, like, like, like);
  }
  return { sql: where.join(' AND '), args };
}

const OUT_FROM = `FROM transactions t LEFT JOIN payments p ON p.id = t.payment_id LEFT JOIN wallets fw ON fw.id = t.from_wallet
                  LEFT JOIN merchant_units mu ON fw.owner_type = 'unit' AND mu.id = fw.owner_id`;

function serializeOutflow(t) {
  const meta = parseJson(t.metadata, {});
  return {
    id: t.id,
    object: 'outflow',
    type: t.type, // payout : versement des ventes · refund : remboursement d'un client
    kind: t.type === 'refund' ? 'refund' : t.method === 'wallet' ? 'payout_wallet' : 'payout_mobile_money',
    status: t.status,
    amount: Number(t.amount),
    fee: Number(t.fee),
    total: Number(t.amount) + Number(t.fee),
    currency: t.currency,
    method: t.method,
    operator: t.operator,
    phone: t.phone,
    provider_ref: t.provider_ref && !/^mock_/.test(t.provider_ref) ? t.provider_ref : null,
    description: t.description,
    reason: meta.reason || null,
    purpose: meta.purpose || null, // platform_revenue : retrait des revenus · seller_payout : reversement vendeurs
    failure_reason: t.failure_reason,
    payment: t.payment_id ? { id: t.payment_id, reference: t.p_reference, order_refs: parseJson(t.p_order_refs, []), description: t.p_description } : null,
    unit: t.unit_id ? { id: t.unit_id, name: t.unit_name } : null, // service (sous-compte) d'où part l'argent

    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

export async function searchOutflows(merchantId, query, { max = 100 } = {}) {
  const { sql, args } = outflowFilters(merchantId, { ...query, unit: await unitScope(merchantId, query.unit) });
  const { limit, offset } = pageOf(query, max);
  const rows = await q.all(`SELECT t.*, p.reference AS p_reference, p.order_refs AS p_order_refs, p.description AS p_description, mu.id AS unit_id, mu.name AS unit_name
                            ${OUT_FROM} WHERE ${sql} ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  const totals = await q.all(`SELECT t.currency, COUNT(*)::int AS n,
                                COALESCE(SUM(CASE WHEN t.status <> 'failed' THEN t.amount + t.fee ELSE 0 END),0)::bigint AS total
                              ${OUT_FROM} WHERE ${sql} GROUP BY t.currency ORDER BY t.currency`, ...args);
  return {
    object: 'list',
    data: rows.map(serializeOutflow),
    total: totals.reduce((s, t) => s + t.n, 0),
    totals: totals.map((t) => ({ currency: t.currency, count: t.n, total: Number(t.total) })),
    limit, offset,
  };
}

/** Synthèse de la période, par devise, et série quotidienne des encaissements nets. */
export async function monitoringSummary(merchantId, query) {
  const { from, to } = periodOf(query);
  const unit = await unitScope(merchantId, query.unit);
  const ps = paymentScope(unit); const ws = fromWalletScope(unit);
  const paid = await q.all(`SELECT currency, COUNT(*)::int AS n, COALESCE(SUM(amount),0)::bigint AS gross, COALESCE(SUM(fee),0)::bigint AS fees
                              FROM payments WHERE merchant_id = ? AND status IN ('succeeded','partially_refunded','refunded')
                               AND paid_at >= ? AND paid_at < ?${ps.sql} GROUP BY currency`, merchantId, from, to, ...ps.args);
  const attempts = await q.all(`SELECT currency, status, COUNT(*)::int AS n, COALESCE(SUM(amount),0)::bigint AS amount FROM payments
                                 WHERE merchant_id = ? AND created_at >= ? AND created_at < ?${ps.sql} GROUP BY currency, status`, merchantId, from, to, ...ps.args);
  const outs = await q.all(`SELECT t.currency, t.type, t.method, t.status, COUNT(*)::int AS n, COALESCE(SUM(t.amount),0)::bigint AS amount, COALESCE(SUM(t.fee),0)::bigint AS fees
                              FROM transactions t LEFT JOIN wallets fw ON fw.id = t.from_wallet
                             WHERE t.merchant_id = ? AND t.type IN ('payout','refund') AND t.created_at >= ? AND t.created_at < ?${ws.sql}
                             GROUP BY t.currency, t.type, t.method, t.status`, merchantId, from, to, ...ws.args);
  const daily = await q.all(`SELECT currency, substr(paid_at,1,10) AS day, COUNT(*)::int AS n, COALESCE(SUM(amount - fee),0)::bigint AS net
                               FROM payments WHERE merchant_id = ? AND status IN ('succeeded','partially_refunded','refunded')
                                AND paid_at >= ? AND paid_at < ?${ps.sql} GROUP BY 1, 2 ORDER BY 2`, merchantId, from, to, ...ps.args);
  const open = await q.all(`SELECT currency, COUNT(*)::int AS n, COALESCE(SUM(amount),0)::bigint AS amount FROM payments
                             WHERE merchant_id = ? AND (status = 'processing' OR (status = 'requires_payment' AND expires_at >= ?))${ps.sql}
                             GROUP BY currency`, merchantId, new Date().toISOString(), ...ps.args);
  // Solde : celui du service choisi, du compte principal, ou de tous les wallets de l'entreprise.
  const wallets = unit && unit !== 'main'
    ? await q.all("SELECT currency, balance FROM wallets WHERE owner_type = 'unit' AND owner_id = ?", unit)
    : await q.all(`SELECT currency, SUM(balance)::bigint AS balance FROM wallets
                    WHERE (owner_type = 'merchant' AND owner_id = ?)${unit ? '' : " OR (owner_type = 'unit' AND owner_id IN (SELECT id FROM merchant_units WHERE merchant_id = ?))"}
                    GROUP BY currency`, ...(unit ? [merchantId] : [merchantId, merchantId]));
  const splitRows = await q.all(`SELECT currency, amount, fee, refunded_amount, status, breakdown FROM payments
                                  WHERE merchant_id = ? AND breakdown IS NOT NULL AND status IN ('succeeded','partially_refunded','refunded')
                                    AND paid_at >= ? AND paid_at < ?${ps.sql}`, merchantId, from, to, ...ps.args);
  // Répartition vendeurs / plateforme : propre au compte principal (un service ne détient jamais l'argent des vendeurs).
  const revenue = {};
  for (const c of config.currencies) {
    revenue[c] = unit && unit !== 'main'
      ? { currency: c, has_split: false, balance: Number(wallets.find((w) => w.currency === c)?.balance || 0), seller_due: 0, available: Number(wallets.find((w) => w.currency === c)?.balance || 0) }
      : await revenueState(merchantId, c);
  }

  const currencies = config.currencies.map((currency) => {
    const pd = paid.find((r) => r.currency === currency) || { n: 0, gross: 0, fees: 0 };
    const at = attempts.filter((r) => r.currency === currency);
    const count = (sts) => at.filter((r) => sts.includes(r.status)).reduce((s, r) => s + r.n, 0);
    const succeeded = count(PAID);
    const failed = count(['failed']);
    const abandoned = count(['canceled', 'expired']);
    const sum = (rows) => rows.reduce((s, r) => s + Number(r.amount) + Number(r.fees), 0);
    const ok = outs.filter((r) => r.currency === currency && r.status !== 'failed');
    const refunds = ok.filter((r) => r.type === 'refund');
    const payWallet = ok.filter((r) => r.type === 'payout' && r.method === 'wallet');
    const payMm = ok.filter((r) => r.type === 'payout' && r.method !== 'wallet');
    const op = open.find((r) => r.currency === currency) || { n: 0, amount: 0 };
    // Revenus de la période (paiements portant une répartition) + état actuel des fonds.
    const period = { payments: 0, gross: 0, pay243_fees: 0, extra: 0, platform_gross: 0, platform_net: 0, seller_total: 0, fees: {} };
    for (const p of splitRows.filter((r) => r.currency === currency)) {
      const sp = splitOf(p);
      if (!sp) continue;
      period.payments++; period.gross += Number(p.amount); period.pay243_fees += sp.pay243_fee; period.extra += sp.extra;
      period.platform_gross += sp.platform_gross; period.platform_net += sp.platform_net ?? 0; period.seller_total += sp.seller_total;
      for (const [k, v] of Object.entries(sp.fees)) period.fees[k] = (period.fees[k] || 0) + v;
    }
    return {
      currency,
      balance: Number(wallets.find((w) => w.currency === currency)?.balance || 0),
      revenue: { ...revenue[currency], period },
      received: { count: pd.n, gross: Number(pd.gross), fees: Number(pd.fees), net: Number(pd.gross) - Number(pd.fees) },
      attempts: { total: at.reduce((s, r) => s + r.n, 0), succeeded, failed, abandoned, success_rate: succeeded + failed + abandoned ? succeeded / (succeeded + failed + abandoned) : null },
      open: { count: op.n, amount: Number(op.amount) },
      outflows: {
        total: sum(ok),
        refunds: { count: refunds.reduce((s, r) => s + r.n, 0), amount: sum(refunds) },
        payouts_wallet: { count: payWallet.reduce((s, r) => s + r.n, 0), amount: sum(payWallet) },
        payouts_mobile_money: { count: payMm.reduce((s, r) => s + r.n, 0), amount: sum(payMm) },
        pending: outs.filter((r) => r.currency === currency && r.status === 'pending').reduce((s, r) => s + r.n, 0),
      },
      daily: daily.filter((r) => r.currency === currency).map((r) => ({ day: r.day, count: r.n, net: Number(r.net) })),
    };
  });
  return { object: 'merchant_summary', from, to, currencies };
}

// ---------------- Export CSV (séparateur « ; », lisible par Excel en français) ----------------
const cell = (v) => {
  const s = v == null ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // pas d'injection de formule dans le tableur
  return /[";\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const dec = (minor) => (minor == null ? '' : (Number(minor) / 100).toFixed(2).replace('.', ','));
const toCsv = (head, rows) => '﻿' + [head, ...rows].map((r) => r.map(cell).join(';')).join('\r\n') + '\r\n';

export function paymentsCsv(list) {
  return toCsv(
    ['Date', 'Référence Pay243', 'Référence marchand', 'N° de vente / commande', 'Description', 'Statut', 'Moyen', 'Opérateur', 'Payeur', 'Téléphone', 'Devise', 'Montant', 'Frais', 'Net', 'Remboursé', 'Part vendeurs', 'Dont réservé', 'Revenu plateforme', 'Payé le', 'Créé le', 'Service'],
    list.map((p) => [
      p.paid_at || p.created_at, p.id, p.reference, (p.order_refs || []).join(', '), p.description, p.status, p.method,
      p.payer?.operator, p.payer?.name, p.payer?.phone, p.currency, dec(p.amount), dec(p.fee), dec(p.net), dec(p.refunded_amount),
      dec(p.split?.seller_total), dec(p.split?.seller_due), dec(p.split?.platform_net), p.paid_at, p.created_at, p.unit?.name || 'Compte principal',
    ]),
  );
}

export function outflowsCsv(list) {
  return toCsv(
    ['Date', 'Référence Pay243', 'Type', 'Statut', 'Moyen', 'Opérateur', 'Téléphone', 'Devise', 'Montant', 'Frais', 'Total débité', 'Paiement lié', 'Référence marchand', 'N° de vente / commande', 'Motif', 'Réf. opérateur', 'Échec', 'Service'],
    list.map((o) => [
      o.created_at, o.id, o.kind, o.status, o.method, o.operator, o.phone, o.currency, dec(o.amount), dec(o.fee), dec(o.total),
      o.payment?.id, o.payment?.reference, (o.payment?.order_refs || []).join(', '), o.reason || o.description, o.provider_ref, o.failure_reason,
      o.unit?.name || 'Compte principal',
    ]),
  );
}
