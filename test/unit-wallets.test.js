// Onglet Wallet d'un compte entreprise avec services : chaque service a son propre wallet, à côté du compte principal,
// et l'argent de chaque wallet est géré indépendamment (solde, historique, envois, retraits, conversions).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.RATE_LIMIT_AUTH = '1000';
process.env.RATE_LIMIT_OTP = '1000';
process.env.RATE_LIMIT_MONEY = '1000';
const ADMIN_KEY = 'adm_test_unitwallets_0123456789ab';
process.env.ADMIN_KEYS = `wallets:${ADMIN_KEY}`;

const { openDb, closeDb, q } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { auditLedger, createTxn, move, getWallet, systemWallet } = await import('../src/ledger.js');

let server; let base;
before(async () => { await openDb({}); server = createApp().listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.close(); await closeDb(); });

async function api(method, path, { token, body } = {}) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}
const admin = (method, path, body) => api(method, `/v1/admin${path}`, { token: ADMIN_KEY, body });

let seq = 0;
async function register(body) {
  seq += 1;
  const email = `${body.full_name.toLowerCase().replace(/[^a-z]+/g, '.')}${seq}@test.cd`;
  if (body.account_type === 'business') {
    body.business = { rccm: `CD/KNG/RCCM/25-B-8${String(seq).padStart(4, '0')}`, address: '12, avenue du Commerce, Gombe', city: 'Kinshasa', phone: '0812345678', email: `contact${seq}@entreprise.cd`, fax: '0812345679', website: 'www.entreprise.cd' };
  }
  const otp = await api('POST', '/v1/auth/otp', { body: { email, purpose: 'register' } });
  const security_questions = [['birth_city', 'Goma'], ['first_school', 'Lycée Wima'], ['mother_maiden', 'Mbuyi']].map(([question, answer]) => ({ question, answer, answer_confirm: answer }));
  const emergency_contact = { full_name: 'Contact Urgence', address: '1, avenue de la Paix, Kinshasa', phone: `08970001${String(seq).padStart(2, '0')}`, email: `urgence${seq}@proche.cd`, relation: 'Parent' };
  const r = await api('POST', '/v1/auth/register', { body: { account_type: 'personal', phone: `08960001${String(seq).padStart(2, '0')}`, security_questions, emergency_contact, ...body, email, otp_code: otp.body.sandbox_code } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await q.run('UPDATE users SET activated_at=? WHERE id=?', new Date().toISOString(), r.body.user.id);
  if (body.account_type === 'business') {
    const up = await fetch(`${base}/v1/me/business-document`, { method: 'POST', headers: { Authorization: `Bearer ${r.body.token}`, 'Content-Type': 'application/pdf' }, body: Buffer.from('%PDF-1.4\n%%EOF\n') });
    assert.equal(up.status, 201, 'document RCCM envoyé');
  }
  return r.body;
}

async function business(name, ownerName) {
  const b = await register({ account_type: 'business', business_name: name, full_name: ownerName, password: 'motdepasse7', pin: '7391' });
  const m = (await api('GET', '/v1/merchants/me', { token: b.token })).body;
  assert.equal((await admin('POST', `/merchants/${m.id}/access`, { action: 'enable', reason: 'Dossier vérifié' })).status, 200);
  return { token: b.token, merchantId: m.id };
}

/** Crédite directement un wallet (comme une recharge confirmée). */
async function fund(wallet, amount) {
  const t = await createTxn({ type: 'topup', status: 'succeeded', amount, currency: wallet.currency, method: 'mobile_money', from_wallet: (await systemWallet('float_mpesa', wallet.currency)).id, to_wallet: wallet.id });
  await move(t.id, t.from_wallet, wallet.id, amount);
}

const S = {};
const biz = (method, path, body) => api(method, path, { token: S.biz.token, body });
const bal = async (unit, currency = 'USD') => (await biz('GET', `/v1/wallets${unit ? `?unit_id=${unit}` : ''}`)).body.data.find((w) => w.currency === currency).balance;

before(async () => {
  while (!base) await new Promise((r) => setTimeout(r, 10)); // le serveur de test démarre dans le premier before
  S.biz = await business('Groupe Lukeni', 'Paul Lukeni');
  S.client = await register({ full_name: 'Esther Kalala', password: 'motdepasse8', pin: '6284' });
  S.ventes = (await biz('POST', '/v1/merchants/me/units', { name: 'Ventes' })).body.id;
  S.livraison = (await biz('POST', '/v1/merchants/me/units', { name: 'Livraison' })).body.id;
  await fund(await getWallet('merchant', S.biz.merchantId, 'USD'), 5000); // 50 $ sur le compte principal
  await fund(await getWallet('unit', S.ventes, 'USD'), 10000); // 100 $ sur Ventes
});

test('wallet entreprise : le compte principal et chaque service ont leur propre wallet', async () => {
  const main = await biz('GET', '/v1/wallets');
  assert.equal(main.status, 200);
  assert.deepEqual(main.body.accounts.map((a) => a.name), ['Compte principal', 'Ventes', 'Livraison'], 'GET /v1/wallets (src/routes/wallet.js) liste les wallets de l’entreprise');
  assert.deepEqual(main.body.account, { id: 'main', name: 'Compte principal', account_no: null });
  const usd = (a) => a.balances.find((b) => b.currency === 'USD').balance;
  assert.deepEqual(main.body.accounts.map(usd), [5000, 10000, 0], 'chaque onglet porte le solde de son propre wallet');
  assert.equal(await bal(null), 5000);
  const v = await biz('GET', `/v1/wallets?unit_id=${S.ventes}`);
  const { account_no: ventesNo, ...ventesAccount } = v.body.account;
  assert.deepEqual(ventesAccount, { id: S.ventes, name: 'Ventes' });
  assert.match(ventesNo, /^\d{8}\|SRV\|\d{8}-\d+#$/, 'numéro de compte du service');
  assert.equal(await bal(S.ventes), 10000);
  assert.equal(await bal(S.livraison), 0);
});

test('wallet de service : un envoi ne débite que ce service, et n’apparaît que dans son historique', async () => {
  const r = await biz('POST', '/v1/transfers', { unit_id: S.ventes, to: S.client.user.email, amount: 3000, currency: 'USD', pin: '7391', note: 'Remboursement client' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(await bal(S.ventes), 7000, 'Ventes débité');
  assert.equal(await bal(null), 5000, 'compte principal intact');
  assert.equal(await bal(S.livraison), 0, 'Livraison intact');
  const hv = (await biz('GET', `/v1/transactions?unit_id=${S.ventes}`)).body.data.map((t) => t.id);
  const hm = (await biz('GET', '/v1/transactions')).body.data.map((t) => t.id);
  assert.ok(hv.includes(r.body.id), 'dans l’historique de Ventes');
  assert.ok(!hm.includes(r.body.id), 'pas dans celui du compte principal');
  assert.equal((await biz('GET', `/v1/transactions?unit_id=${S.livraison}`)).body.data.length, 0, 'Livraison : aucune opération');
  assert.equal((await biz('GET', `/v1/transactions/${r.body.id}`)).status, 200, 'détail accessible');
  const t = await q.get('SELECT metadata FROM transactions WHERE id=?', r.body.id);
  assert.equal(JSON.parse(t.metadata).from_unit, S.ventes);
});

test('wallet de service : le solde d’un autre wallet ne compense jamais un solde insuffisant', async () => {
  const r = await biz('POST', '/v1/transfers', { unit_id: S.livraison, to: S.client.user.email, amount: 1000, currency: 'USD', pin: '7391' });
  assert.equal(r.status, 402, 'Livraison est vide, même si le compte principal et Ventes ont de l’argent');
  assert.equal(r.body.error.code, 'insufficient_funds');
  assert.equal(await bal(null), 5000);
  assert.equal(await bal(S.ventes), 7000);
});

test('wallet de service : conversion et retrait restent dans le service', async () => {
  const c = await biz('POST', '/v1/conversions', { unit_id: S.ventes, from_currency: 'USD', to_currency: 'CDF', amount: 1000, pin: '7391' });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  assert.equal(await bal(S.ventes), 6000);
  assert.equal(await bal(S.ventes, 'CDF'), c.body.metadata.to_amount, 'les francs arrivent sur Ventes');
  assert.equal(await bal(null, 'CDF'), 0, 'pas sur le compte principal');

  const w = await biz('POST', '/v1/withdrawals', { unit_id: S.ventes, phone: '0812345678', operator: 'mpesa', currency: 'USD', amount: 2000, pin: '7391' });
  assert.equal(w.status, 202, JSON.stringify(w.body));
  assert.equal(await bal(S.ventes), 6000 - 2000 - 20, 'montant + 1 % de frais pris sur Ventes');
  assert.equal(await bal(null), 5000);
});

test('page marchand : filtre par service (sorties, synthèse, solde)', async () => {
  const outs = async (unit) => (await biz('GET', `/v1/merchants/me/outflows${unit ? `?unit=${unit}` : ''}`)).body;
  const ventes = await outs(S.ventes);
  assert.equal(ventes.total, 2, 'GET /v1/merchants/me/outflows?unit= (src/services/merchantMonitoring.js) : envoi + retrait de Ventes');
  assert.ok(ventes.data.every((o) => o.unit?.name === 'Ventes'), 'chaque sortie indique son service');
  assert.equal((await outs('main')).total, 0, 'compte principal : aucune sortie');
  assert.equal((await outs(S.livraison)).total, 0);
  assert.equal((await outs()).total, 2, 'tous les wallets');

  const sum = async (unit) => (await biz('GET', `/v1/merchants/me/monitoring/summary${unit ? `?unit=${unit}` : ''}`)).body.currencies.find((c) => c.currency === 'USD');
  assert.equal((await sum(S.ventes)).balance, await bal(S.ventes), 'solde du service');
  assert.equal((await sum('main')).balance, 5000, 'solde du compte principal');
  assert.equal((await sum()).balance, 5000 + (await bal(S.ventes)), 'tous les wallets de l’entreprise');
  assert.equal((await sum(S.ventes)).outflows.total, 3000 + 2000 + 20, 'sorties de Ventes (envoi, retrait + frais)');
  assert.equal((await sum('main')).outflows.total, 0);

  const csv = await (await fetch(`${base}/v1/merchants/me/outflows?format=csv&unit=${S.ventes}`, { headers: { Authorization: `Bearer ${S.biz.token}` } })).text();
  assert.match(csv.split('\r\n')[0], /;Service$/);
  assert.match(csv.split('\r\n')[1], /;Ventes$/);

  const other = await business('Atelier Kasa', 'Marc Kasa');
  const r = await api('GET', `/v1/merchants/me/outflows?unit=${S.ventes}`, { token: other.token });
  assert.equal(r.status, 404, 'service d’une autre entreprise');
  assert.equal(r.body.error.code, 'unit_not_found');
});

test('wallet de service : refusé pour un service d’une autre entreprise ou un compte personnel', async () => {
  const other = await business('Atelier Nsele', 'Joseph Nsele');
  const r = await api('GET', `/v1/wallets?unit_id=${S.ventes}`, { token: other.token });
  assert.equal(r.status, 404);
  assert.equal(r.body.error.code, 'unit_not_found');
  const t = await api('POST', '/v1/transfers', { token: other.token, body: { unit_id: S.ventes, to: S.client.user.email, amount: 100, currency: 'USD', pin: '7391' } });
  assert.equal(t.status, 404, 'impossible de dépenser l’argent du service d’une autre entreprise');
  const p = await api('GET', `/v1/wallets?unit_id=${S.ventes}`, { token: S.client.token });
  assert.equal(p.status, 404);
  assert.deepEqual((await api('GET', '/v1/wallets', { token: S.client.token })).body.accounts, [], 'compte personnel : pas de choix de wallet');
});

test('wallet de service : un service archivé n’est plus proposé', async () => {
  // Ventes doit être vide pour être archivé : on garde Ventes, on archive Livraison (vide).
  assert.equal((await biz('DELETE', `/v1/merchants/me/units/${S.livraison}`)).status, 200);
  assert.deepEqual((await biz('GET', '/v1/wallets')).body.accounts.map((a) => a.name), ['Compte principal', 'Ventes']);
  const r = await biz('GET', `/v1/wallets?unit_id=${S.livraison}`);
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'unit_archived');
  for (const row of await auditLedger()) assert.equal(Number(row.total), 0, `grand livre ${row.currency} déséquilibré`);
});

test('relevé par service : mois, CSV et nom de fichier propres à chaque wallet', async () => {
  const list = async (unit) => biz('GET', `/v1/me/statements${unit ? `?unit_id=${unit}` : ''}`);
  const main = (await list()).body;
  assert.deepEqual(main.accounts.map((a) => [a.name, a.archived]), [['Compte principal', false], ['Ventes', false], ['Livraison', true]],
    'GET /v1/me/statements (src/routes/settings.js) : chaque service a son relevé, archivé compris');
  assert.deepEqual(main.account, { id: 'main', name: 'Compte principal' });
  const month = new Date().toISOString().slice(0, 7);
  assert.equal(main.data.find((m) => m.month === month).count, 1, 'compte principal : sa seule recharge');
  const ventes = (await list(S.ventes)).body;
  assert.deepEqual(ventes.account, { id: S.ventes, name: 'Ventes' });
  assert.equal(ventes.data.find((m) => m.month === month).count, 4, 'Ventes : recharge, envoi, conversion, retrait');
  assert.deepEqual((await list(S.livraison)).body.data, [], 'Livraison (archivé, sans opération) : relevé vide mais consultable');

  const csv = async (unit) => fetch(`${base}/v1/me/statements/${month}${unit ? `?unit_id=${unit}` : ''}`, { headers: { Authorization: `Bearer ${S.biz.token}` } });
  const rv = await csv(S.ventes);
  assert.equal(rv.status, 200);
  assert.match(rv.headers.get('content-disposition'), new RegExp(`releve-pay243-${month}-ventes\\.csv`));
  const rows = (await rv.text()).trim().split('\r\n');
  assert.equal(rows.length, 1 + 4, 'en-tête + 4 opérations de Ventes');
  assert.ok(rows.slice(1).some((l) => l.includes(';Retrait du service Ventes;') && l.endsWith(';-20,20')), 'retrait (versement) : net −(montant + frais) sur Ventes');
  const conv = rows.find((l) => l.includes(';conversion;'));
  assert.ok(conv.endsWith(';USD;-10,00;;-10,00'), `conversion : le montant converti sort du compte, signe « − » comme le net (${conv})`);
  const rm = await csv();
  assert.match(rm.headers.get('content-disposition'), new RegExp(`releve-pay243-${month}\\.csv`));
  assert.equal((await rm.text()).trim().split('\r\n').length, 1 + 1, 'compte principal : sa recharge seulement');

  const other = await business('Atelier Mbala', 'Rose Mbala');
  const r = await api('GET', `/v1/me/statements?unit_id=${S.ventes}`, { token: other.token });
  assert.equal(r.status, 404, 'relevé du service d’une autre entreprise');
  assert.equal(r.body.error.code, 'unit_not_found');
  assert.equal((await fetch(`${base}/v1/me/statements/${month}?unit_id=${S.ventes}`, { headers: { Authorization: `Bearer ${S.client.token}` } })).status, 404, 'compte personnel');
  assert.deepEqual((await api('GET', '/v1/me/statements', { token: S.client.token })).body.accounts, [], 'compte personnel : pas de choix de compte');
});
