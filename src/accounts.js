// Compte d'un utilisateur : le wallet sur lequel passent ses opérations.
// Une entreprise n'a qu'un compte : celui de son espace marchand.
import { q, tx } from './db.js';
import { createTxn, getWallet, move } from './ledger.js';
import { HttpError } from './util.js';
import { config } from './config.js';

/**
 * Wallet choisi par un compte entreprise : null (compte principal) ou un de ses services actifs.
 * Chaque service a son propre wallet, géré indépendamment du compte principal.
 */
export async function accountUnit(user, raw) {
  if (raw == null || raw === '' || raw === 'main') return null;
  const u = user.account_type === 'business'
    ? await q.get(`SELECT u.* FROM merchant_units u JOIN merchants m ON m.id = u.merchant_id
                    WHERE u.id=? AND m.owner_user_id=?`, String(raw), user.id)
    : null;
  if (!u) throw new HttpError(404, 'unit_not_found', 'Service introuvable.');
  if (u.archived_at) throw new HttpError(409, 'unit_archived', `Le service « ${u.name} » est archivé.`);
  return u;
}

/** Wallets proposés à un compte entreprise : le compte principal puis ses services actifs, avec leurs soldes (vide sans service). */
export async function accountChoices(user) {
  if (user.account_type !== 'business') return [];
  const m = await q.get('SELECT id FROM merchants WHERE owner_user_id=?', user.id);
  if (!m) return [];
  const rows = await q.all('SELECT id, account_no, name FROM merchant_units WHERE merchant_id=? AND archived_at IS NULL ORDER BY created_at', m.id);
  if (!rows.length) return [];
  const ws = await q.all(`SELECT owner_type, owner_id, currency, balance FROM wallets
                           WHERE (owner_type='merchant' AND owner_id=?) OR (owner_type='unit' AND owner_id IN (SELECT id FROM merchant_units WHERE merchant_id=?))`, m.id, m.id);
  const balances = (type, id) => config.currencies.map((c) => ({ currency: c, balance: Number(ws.find((w) => w.owner_type === type && w.owner_id === id && w.currency === c)?.balance || 0) }));
  return [
    { id: 'main', name: 'Compte principal', balances: balances('merchant', m.id) },
    ...rows.map((u) => ({ id: u.id, account_no: u.account_no || null, name: u.name, balances: balances('unit', u.id) })),
  ];
}

/** Le wallet du compte dans une devise (ou celui d'un service de l'entreprise, voir accountUnit). */
export async function accountWallet(user, currency, unit = null) {
  if (unit) return getWallet('unit', unit.id, currency);
  const m = user.account_type === 'business' ? await q.get('SELECT id FROM merchants WHERE owner_user_id=?', user.id) : null;
  return m ? getWallet('merchant', m.id, currency) : getWallet('user', user.id, currency);
}

/** Tous les wallets du compte, services compris (accès au détail d'une opération). */
export async function allAccountWalletIds(user) {
  const units = user.account_type === 'business'
    ? await q.all(`SELECT w.id FROM wallets w JOIN merchant_units u ON u.id = w.owner_id JOIN merchants m ON m.id = u.merchant_id
                    WHERE w.owner_type='unit' AND m.owner_user_id=?`, user.id)
    : [];
  return [...(await accountWalletIds(user)), ...units.map((w) => w.id)];
}

/**
 * Les wallets dont l'historique est celui du compte : pour une entreprise, ceux de son espace marchand et ses anciens wallets personnels.
 * Pour un service : ses seuls wallets.
 */
export async function accountWalletIds(user, unit = null) {
  if (unit) return (await q.all("SELECT id FROM wallets WHERE owner_type='unit' AND owner_id=?", unit.id)).map((w) => w.id);
  const rows = user.account_type === 'business'
    ? await q.all("SELECT id FROM wallets WHERE (owner_type='user' AND owner_id=?) OR (owner_type='merchant' AND owner_id IN (SELECT id FROM merchants WHERE owner_user_id=?))", user.id, user.id)
    : await q.all("SELECT id FROM wallets WHERE owner_type='user' AND owner_id=?", user.id);
  return rows.map((w) => w.id);
}

/**
 * Regroupement des comptes (au démarrage) : le solde resté sur le wallet personnel d'une entreprise
 * passe sur son compte marchand, par une écriture tracée du grand livre. Sans effet une fois les soldes à zéro.
 */
export async function consolidateBusinessWallets() {
  const rows = await q.all(`SELECT w.id AS wallet_id, w.currency, m.id AS merchant_id FROM wallets w
                              JOIN users u ON u.id = w.owner_id AND u.account_type = 'business'
                              JOIN merchants m ON m.owner_user_id = u.id
                             WHERE w.owner_type = 'user' AND w.balance > 0`);
  for (const r of rows) {
    await tx(async () => {
      const from = await q.get('SELECT balance FROM wallets WHERE id=? FOR UPDATE', r.wallet_id);
      const amount = Number(from.balance);
      if (amount <= 0) return;
      const to = await getWallet('merchant', r.merchant_id, r.currency);
      const t = await createTxn({
        type: 'payout', status: 'succeeded', amount, currency: r.currency, method: 'wallet', from_wallet: r.wallet_id, to_wallet: to.id,
        description: 'Regroupement des comptes : le compte de l’entreprise est son compte marchand',
      });
      await move(t.id, r.wallet_id, to.id, amount);
    });
  }
}
