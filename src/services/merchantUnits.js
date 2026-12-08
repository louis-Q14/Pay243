// =====================================================================
//  Sous-comptes d'une entreprise : un service (Ventes, Livraison, Atelier…)
// =====================================================================
// Chaque service a son propre solde (wallets owner_type 'unit'), ses clés API et ses liens de paiement :
// un paiement rattaché à un service crédite ce service. Le titulaire du compte entreprise gère tout et
// transfère librement, sans frais, entre le compte principal (wallet 'merchant') et ses services.
import { config } from '../config.js';
import { isUniqueViolation, q, tx } from '../db.js';
import { createTxn, getWallet, lockWallet, move } from '../ledger.js';
import { HttpError, assertAmount, assertCurrency, newId, now } from '../util.js';
import { assertWithdrawal } from './paymentSplit.js';
import { nextAccountNo } from './accountNumbers.js';

export const MAX_UNITS = 20;
export const MAIN = 'main';

/** Wallet qui reçoit l'argent d'un paiement : celui du service, sinon le compte principal de l'entreprise. */
export const payeeWallet = (merchantId, unitId, currency) => (unitId ? getWallet('unit', unitId, currency) : getWallet('merchant', merchantId, currency));

/** Wallet d'un paiement déjà enregistré. */
export const paymentWallet = (p) => payeeWallet(p.merchant_id, p.unit_id, p.currency);

const unitNotFound = () => new HttpError(404, 'unit_not_found', 'Service introuvable.');

/** Service actif de l'entreprise (refuse un service archivé ou d'une autre entreprise). */
export async function activeUnit(merchantId, unitId) {
  const u = await q.get('SELECT * FROM merchant_units WHERE id=? AND merchant_id=?', String(unitId || ''), merchantId);
  if (!u) throw unitNotFound();
  if (u.archived_at) throw new HttpError(409, 'unit_archived', `Le service « ${u.name} » est archivé.`);
  return u;
}

/** unit_id facultatif d'une requête : null (compte principal) ou un service actif de l'entreprise. */
export async function optionalUnit(merchantId, raw) {
  if (raw == null || raw === '' || raw === MAIN) return null;
  return activeUnit(merchantId, raw);
}

async function balancesOf(ownerType, ownerId) {
  const out = [];
  for (const c of config.currencies) out.push({ currency: c, balance: Number((await getWallet(ownerType, ownerId, c)).balance) });
  return out;
}

export async function serializeUnit(u) {
  const { n } = await q.get('SELECT COUNT(*)::int AS n FROM api_keys WHERE unit_id=? AND revoked_at IS NULL', u.id);
  return { id: u.id, account_no: u.account_no || null, object: 'unit', name: u.name, balances: await balancesOf('unit', u.id), api_keys: n, created_at: u.created_at, archived_at: u.archived_at || null };
}

/** Compte principal + services actifs, avec leurs soldes. */
export async function listUnits(m) {
  const rows = await q.all('SELECT * FROM merchant_units WHERE merchant_id=? AND archived_at IS NULL ORDER BY created_at', m.id);
  const data = [];
  for (const u of rows) data.push(await serializeUnit(u));
  return { object: 'list', main: { id: MAIN, name: 'Compte principal', balances: await balancesOf('merchant', m.id) }, data, max: MAX_UNITS };
}

function cleanName(raw) {
  const name = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 60) throw new HttpError(400, 'invalid_unit_name', 'Nom du service requis (2 à 60 caractères).');
  if (name.toLowerCase() === 'compte principal') throw new HttpError(400, 'invalid_unit_name', '« Compte principal » est réservé : choisissez un autre nom.');
  return name;
}
const nameTaken = (name) => new HttpError(409, 'unit_name_taken', `Vous avez déjà un service nommé « ${name} ».`);

export async function createUnit(m, rawName) {
  const name = cleanName(rawName);
  const id = newId('unit');
  try {
    await tx(async () => {
      await q.get('SELECT id FROM merchants WHERE id=? FOR UPDATE', m.id); // deux créations simultanées ne dépassent pas la limite
      const { n } = await q.get('SELECT COUNT(*)::int AS n FROM merchant_units WHERE merchant_id=? AND archived_at IS NULL', m.id);
      if (n >= MAX_UNITS) throw new HttpError(400, 'too_many_units', `${MAX_UNITS} services maximum : archivez-en un avant d'en créer un nouveau.`);
      await q.run('INSERT INTO merchant_units (id, account_no, merchant_id, name, created_at) VALUES (?,?,?,?,?)', id, await nextAccountNo('unit'), m.id, name, now());
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw nameTaken(name);
    throw e;
  }
  return serializeUnit(await q.get('SELECT * FROM merchant_units WHERE id=?', id));
}

export async function renameUnit(m, unitId, rawName) {
  const u = await activeUnit(m.id, unitId);
  const name = cleanName(rawName);
  try {
    await q.run('UPDATE merchant_units SET name=? WHERE id=?', name, u.id);
  } catch (e) {
    if (isUniqueViolation(e)) throw nameTaken(name);
    throw e;
  }
  return serializeUnit(await q.get('SELECT * FROM merchant_units WHERE id=?', u.id));
}

/** Archive un service vide : ses clés API sont révoquées, ses liens de paiement non payés annulés. */
export async function archiveUnit(m, unitId) {
  return tx(async () => {
    const u = await activeUnit(m.id, unitId);
    const ws = await q.all("SELECT currency, balance FROM wallets WHERE owner_type='unit' AND owner_id=? FOR UPDATE", u.id);
    const left = ws.filter((w) => Number(w.balance) !== 0);
    if (left.length) {
      throw new HttpError(409, 'unit_not_empty', `Le service « ${u.name} » a encore ${left.map((w) => `${(Number(w.balance) / 100).toFixed(2).replace('.', ',')} ${w.currency}`).join(' et ')} : transférez ce solde avant de l'archiver.`);
    }
    if (await q.get("SELECT id FROM payments WHERE unit_id=? AND status='processing'", u.id)) {
      throw new HttpError(409, 'unit_busy', 'Un paiement de ce service est en cours de confirmation : réessayez dans quelques minutes.');
    }
    const ts = now();
    await q.run('UPDATE merchant_units SET archived_at=? WHERE id=?', ts, u.id);
    await q.run('UPDATE api_keys SET revoked_at=? WHERE unit_id=? AND revoked_at IS NULL', ts, u.id);
    await q.run("UPDATE payments SET status='canceled', updated_at=? WHERE unit_id=? AND status='requires_payment'", ts, u.id);
    return { id: u.id, account_no: u.account_no || null, object: 'unit', name: u.name, archived_at: ts };
  });
}

/**
 * Transfert interne, instantané et sans frais, entre le compte principal et un service, ou entre deux services.
 * from / to : 'main' ou l'identifiant d'un service actif. Sortir du compte principal respecte l'argent réservé aux vendeurs.
 */
export async function transferBetweenUnits(m, body) {
  const currency = assertCurrency(body?.currency);
  const amount = assertAmount(body?.amount);
  const fromId = body?.from || MAIN;
  const toId = body?.to || MAIN;
  if (fromId === toId) throw new HttpError(400, 'same_unit', 'Choisissez deux comptes différents.');
  const from = fromId === MAIN ? null : await activeUnit(m.id, fromId);
  const to = toId === MAIN ? null : await activeUnit(m.id, toId);
  const label = (u) => (u ? u.name : 'Compte principal');
  const note = body?.note ? String(body.note).trim().slice(0, 140) : '';
  return tx(async () => {
    const fw = await lockWallet((await payeeWallet(m.id, from?.id, currency)).id);
    if (Number(fw.balance) < amount) throw new HttpError(402, 'insufficient_funds', `Solde ${currency} insuffisant sur « ${label(from)} ».`);
    if (!from) await assertWithdrawal(m.id, currency, amount, 'platform_revenue', Number(fw.balance));
    const tw = await payeeWallet(m.id, to?.id, currency);
    const t = await createTxn({
      type: 'internal_transfer', status: 'succeeded', amount, currency, method: 'wallet', from_wallet: fw.id, to_wallet: tw.id, merchant_id: m.id,
      description: `Transfert ${label(from)} → ${label(to)}${note ? ` — ${note}` : ''}`,
      metadata: { counterparty: m.name, from_unit: from?.id || null, to_unit: to?.id || null, ...(note ? { reason: note } : {}) },
    });
    await move(t.id, fw.id, tw.id, amount);
    return { id: t.id, object: 'internal_transfer', amount, currency, from: { id: fromId, name: label(from) }, to: { id: toId, name: label(to) }, created_at: t.created_at };
  });
}
