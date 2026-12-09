// Comptes entreprise : plusieurs sous-comptes, un par service (Ventes, Livraison…), chacun avec son propre solde,
// ses clés API et ses liens de paiement. Le titulaire gère tout et transfère entre ses services sans frais.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.RATE_LIMIT_AUTH = '1000';
process.env.RATE_LIMIT_OTP = '1000';
process.env.RATE_LIMIT_MONEY = '1000';
const ADMIN_KEY = 'adm_test_units_0123456789abcdef';
process.env.ADMIN_KEYS = `services:${ADMIN_KEY}`;

const { openDb, closeDb, q } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { auditLedger, createTxn, move, getWallet, systemWallet } = await import('../src/ledger.js');
const { safeguardingReport } = await import('../src/services/reconciliation.js');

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
    body.business = { rccm: `CD/KNG/RCCM/25-B-7${String(seq).padStart(4, '0')}`, address: '12, avenue du Commerce, Gombe', city: 'Kinshasa', phone: '0812345678', email: `contact${seq}@entreprise.cd`, fax: '0812345679', website: 'www.entreprise.cd' };
  }
  const otp = await api('POST', '/v1/auth/otp', { body: { email, purpose: 'register' } });
  const security_questions = [['birth_city', 'Goma'], ['first_school', 'Lycée Wima'], ['mother_maiden', 'Mbuyi']].map(([question, answer]) => ({ question, answer, answer_confirm: answer }));
  const emergency_contact = { full_name: 'Contact Urgence', address: '1, avenue de la Paix, Kinshasa', phone: `08970000${String(seq).padStart(2, '0')}`, email: `urgence${seq}@proche.cd`, relation: 'Parent' };
  const r = await api('POST', '/v1/auth/register', { body: { account_type: 'personal', phone: `08960000${String(seq).padStart(2, '0')}`, security_questions, emergency_contact, ...body, email, otp_code: otp.body.sandbox_code } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await q.run('UPDATE users SET activated_at=? WHERE id=?', new Date().toISOString(), r.body.user.id);
  if (body.account_type === 'business') {
    const up = await fetch(`${base}/v1/me/business-document`, { method: 'POST', headers: { Authorization: `Bearer ${r.body.token}`, 'Content-Type': 'application/pdf' }, body: Buffer.from('%PDF-1.4\n%%EOF\n') });
    assert.equal(up.status, 201, 'document RCCM envoyé');
  }
  return r.body;
}

async function business(name, owner) {
  const b = await register({ account_type: 'business', business_name: name, full_name: owner, password: 'motdepasse7', pin: '7391' });
  const m = (await api('GET', '/v1/merchants/me', { token: b.token })).body;
  assert.equal((await admin('POST', `/merchants/${m.id}/access`, { action: 'enable', reason: 'Dossier vérifié' })).status, 200);
  return { token: b.token, merchantId: m.id };
}

/** Une entreprise (Groupe Lukeni) et une cliente avec 500 $ sur son wallet. */
const S = {};
async function setup() {
  if (S.biz) return S;
  S.biz = await business('Groupe Lukeni', 'Paul Lukeni');
  const buyer = await register({ full_name: 'Esther Kalala', password: 'motdepasse8', pin: '6284' });
  const w = await getWallet('user', buyer.user.id, 'USD');
  const t = await createTxn({ type: 'topup', status: 'succeeded', amount: 50000, currency: 'USD', method: 'mobile_money', from_wallet: (await systemWallet('float_mpesa', 'USD')).id, to_wallet: w.id });
  await move(t.id, t.from_wallet, w.id, 50000);
  S.buyer = buyer.token;
  return S;
}
const owner = (method, path, body) => api(method, `/v1/merchants/me${path}`, { token: S.biz.token, body });
const pay = (id) => api('POST', `/v1/checkout/${id}/pay`, { token: S.buyer, body: { method: 'wallet', pin: '6284' } });
const usdOf = (list, id) => (id === 'main' ? list.main : list.data.find((u) => u.id === id)).balances.find((b) => b.currency === 'USD').balance;
const units = async () => (await owner('GET', '/units')).body;

test('services : l’entreprise crée plusieurs sous-comptes (un par service), chacun avec son solde', async () => {
  await setup();
  const ventes = await owner('POST', '/units', { name: 'Service Ventes' });
  assert.equal(ventes.status, 201, `POST /v1/merchants/me/units (src/routes/merchants.js) : ${JSON.stringify(ventes.body)}`);
  assert.equal(ventes.body.name, 'Service Ventes');
  assert.deepEqual(ventes.body.balances.map((b) => b.balance), [0, 0]);
  const livraison = await owner('POST', '/units', { name: '  Livraison   express ' });
  assert.equal(livraison.body.name, 'Livraison express', 'espaces superflus retirés');
  S.ventes = ventes.body.id; S.livraison = livraison.body.id;

  const list = await units();
  assert.equal(list.main.name, 'Compte principal');
  assert.deepEqual(list.data.map((u) => u.name), ['Service Ventes', 'Livraison express']);
  assert.equal(list.max, 20);

  assert.equal((await owner('POST', '/units', { name: 'service ventes' })).body.error?.code, 'unit_name_taken', 'deux services ne portent pas le même nom');
  assert.equal((await owner('POST', '/units', { name: 'X' })).body.error?.code, 'invalid_unit_name');
  assert.equal((await owner('POST', '/units', { name: 'Compte principal' })).body.error?.code, 'invalid_unit_name');
  const renamed = await owner('PATCH', `/units/${S.livraison}`, { name: 'Livraisons' });
  assert.equal(renamed.body.name, 'Livraisons');
});

test('services : 20 services actifs au maximum', async () => {
  await setup();
  const other = await business('Atelier Mbala', 'Rose Mbala');
  const create = (name) => api('POST', '/v1/merchants/me/units', { token: other.token, body: { name } });
  for (let i = 1; i <= 20; i += 1) assert.equal((await create(`Service ${i}`)).status, 201);
  const extra = await create('Service 21');
  assert.equal(extra.status, 400);
  assert.equal(extra.body.error?.code, 'too_many_units');
});

test('services : un lien de paiement d’un service crédite ce service, pas le compte principal', async () => {
  await setup();
  const before = await units();
  const link = await owner('POST', '/payment-links', { amount: 8000, currency: 'USD', description: 'Commande 1001', unit_id: S.ventes });
  assert.equal(link.status, 201, JSON.stringify(link.body));
  assert.equal(link.body.unit_id, S.ventes, 'le paiement indique son service');
  const paid = await pay(link.body.id);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const after = await units();
  assert.equal(usdOf(after, S.ventes) - usdOf(before, S.ventes), 8000 - 200, 'le service reçoit la vente, commission (2,5 %) déduite');
  assert.equal(usdOf(after, 'main'), usdOf(before, 'main'), 'le compte principal ne bouge pas');
  S.ventesPay = link.body.id;

  const onlyVentes = (await owner('GET', `/payments?unit=${S.ventes}`)).body.data;
  assert.deepEqual(onlyVentes.map((p) => p.id), [link.body.id], 'le suivi filtre les paiements par service');
  assert.equal(onlyVentes[0].unit?.name, 'Service Ventes');
  assert.ok(!(await owner('GET', '/payments?unit=main')).body.data.some((p) => p.id === link.body.id));

  const sg = (await safeguardingReport()).find((r) => r.currency === 'USD');
  const unitsTotal = Number((await q.get("SELECT COALESCE(SUM(balance),0) AS s FROM wallets WHERE owner_type='unit' AND currency='USD'")).s);
  const mainTotal = Number((await q.get("SELECT COALESCE(SUM(balance),0) AS s FROM wallets WHERE owner_type='merchant' AND currency='USD'")).s);
  assert.equal(sg.breakdown.merchants, mainTotal + unitsTotal, 'le cantonnement compte aussi l’argent des services');
  for (const row of await auditLedger()) assert.equal(Number(row.total), 0, `grand livre ${row.currency} déséquilibré`);
});

test('services : clé API d’un service — paiements, solde et liste limités à ce service', async () => {
  await setup();
  const k = await owner('POST', '/keys', { mode: 'test', unit_id: S.livraison });
  assert.equal(k.status, 201, JSON.stringify(k.body));
  assert.equal(k.body.unit?.name, 'Livraisons');
  const sk = k.body.secret_key;
  const listed = (await owner('GET', '')).body.api_keys.find((x) => x.unit?.id === S.livraison);
  assert.ok(listed, 'la clé est rattachée à son service dans la liste des clés');

  const p = await api('POST', '/v1/payments', { token: sk, body: { amount: 4000, currency: 'USD', description: 'Frais de livraison' } });
  assert.equal(p.status, 201);
  assert.equal(p.body.unit_id, S.livraison, 'une clé de service crée des paiements pour ce service');
  // L'acheteur voit le service, jamais l'entreprise mère : page de paiement, historique, détail.
  const view = (await api('GET', `/v1/checkout/${p.body.id}`, { token: S.buyer })).body;
  assert.equal(view.merchant.name, 'Livraisons', 'page de paiement : nom du service');
  assert.equal((await pay(p.body.id)).status, 200);
  const hist = (await api('GET', '/v1/transactions', { token: S.buyer })).body.data.find((t) => t.payment_id === p.body.id || t.metadata?.counterparty === 'Livraisons');
  assert.ok(hist, 'paiement présent dans l’historique de l’acheteur');
  assert.ok(!JSON.stringify(hist).includes('Groupe Lukeni'), `l’historique ne montre pas l’entreprise mère : ${JSON.stringify(hist)}`);
  assert.ok(JSON.stringify(hist).includes('Livraisons'), 'l’historique montre le service');
  const bal = (await api('GET', '/v1/balance', { token: sk })).body;
  assert.equal(bal.unit_id, S.livraison);
  assert.equal(bal.available.find((a) => a.currency === 'USD').amount, 4000 - 100, 'le solde de la clé est celui du service');
  const list = (await api('GET', '/v1/payments', { token: sk })).body.data;
  assert.deepEqual(list.map((x) => x.id), [p.body.id], 'la clé ne voit que les paiements de son service');
  assert.equal((await api('GET', `/v1/payments/${S.ventesPay}`, { token: sk })).status, 404, 'ni ceux d’un autre service');

  const split = await api('POST', '/v1/payments', { token: sk, body: { amount: 4000, currency: 'USD', breakdown: [{ label: 'Vendeur', amount: 4000, recipient: 'seller' }] } });
  assert.equal(split.status, 400, 'la répartition vendeurs reste sur le compte principal');
});

test('services : un service d’une autre entreprise est refusé', async () => {
  await setup();
  const other = await business('Boulangerie Nsele', 'Marc Nsele');
  const r = await api('POST', '/v1/merchants/me/payment-links', { token: other.token, body: { amount: 1000, currency: 'USD', unit_id: S.ventes } });
  assert.equal(r.status, 404);
  assert.equal(r.body.error?.code, 'unit_not_found');
  assert.equal((await api('DELETE', `/v1/merchants/me/units/${S.ventes}`, { token: other.token })).status, 404);
});

test('services : transferts sans frais entre services et compte principal, code PIN requis', async () => {
  await setup();
  const b0 = await units();
  const move1 = await owner('POST', '/units/transfers', { from: S.ventes, to: 'main', amount: 5000, currency: 'USD', pin: '7391' });
  assert.equal(move1.status, 201, `POST /v1/merchants/me/units/transfers : ${JSON.stringify(move1.body)}`);
  assert.equal(move1.body.from.name, 'Service Ventes');
  assert.equal(move1.body.to.name, 'Compte principal');
  const b1 = await units();
  assert.equal(usdOf(b1, S.ventes), usdOf(b0, S.ventes) - 5000);
  assert.equal(usdOf(b1, 'main'), usdOf(b0, 'main') + 5000, 'aucun frais');

  assert.equal((await owner('POST', '/units/transfers', { from: 'main', to: S.livraison, amount: 1000, currency: 'USD', pin: '7391' })).status, 201);
  assert.equal((await owner('POST', '/units/transfers', { from: S.livraison, to: S.ventes, amount: 500, currency: 'USD', pin: '7391' })).status, 201);
  const b2 = await units();
  assert.equal(usdOf(b2, S.livraison), usdOf(b1, S.livraison) + 500);

  const badPin = await owner('POST', '/units/transfers', { from: S.ventes, to: 'main', amount: 100, currency: 'USD', pin: '0000' });
  assert.ok(badPin.status >= 400 && badPin.status < 500, `mauvais code PIN refusé : ${JSON.stringify(badPin.body)}`);
  assert.equal(usdOf(await units(), S.ventes), usdOf(b2, S.ventes), 'rien ne bouge avec un mauvais PIN');
  assert.equal((await owner('POST', '/units/transfers', { from: S.ventes, to: S.ventes, amount: 100, currency: 'USD', pin: '7391' })).body.error?.code, 'same_unit');
  assert.equal((await owner('POST', '/units/transfers', { from: S.ventes, to: 'main', amount: 99999999, currency: 'USD', pin: '7391' })).body.error?.code, 'insufficient_funds');
  for (const row of await auditLedger()) assert.equal(Number(row.total), 0, `grand livre ${row.currency} déséquilibré`);
});

test('services : un remboursement part du solde du service qui a encaissé', async () => {
  await setup();
  const k = await owner('POST', '/keys', { mode: 'test' });
  const b0 = await units();
  const r = await api('POST', `/v1/payments/${S.ventesPay}/refunds`, { token: k.body.secret_key, body: { amount: 1000 } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const b1 = await units();
  assert.equal(usdOf(b1, S.ventes), usdOf(b0, S.ventes) - 1000, 'débité du service');
  assert.equal(usdOf(b1, 'main'), usdOf(b0, 'main'), 'pas du compte principal');
});

test('services : le titulaire ne peut pas fermer son compte tant qu’un service a un solde', async () => {
  await setup();
  const r = await api('POST', '/v1/me/close', { token: S.biz.token, body: { password: 'motdepasse7', confirm: 'FERMER' } });
  assert.equal(r.status, 409, `fermeture refusée : ${JSON.stringify(r.body)}`);
  assert.equal(r.body.error?.code, 'balance_not_zero');
});

test('services : archiver un service vide ; ses clés cessent de marcher', async () => {
  await setup();
  const full = await owner('DELETE', `/units/${S.livraison}`);
  assert.equal(full.status, 409, 'un service qui a encore de l’argent ne s’archive pas');
  assert.equal(full.body.error?.code, 'unit_not_empty');
  const rest = usdOf(await units(), S.livraison);
  assert.equal((await owner('POST', '/units/transfers', { from: S.livraison, to: 'main', amount: rest, currency: 'USD', pin: '7391' })).status, 201);
  const sk = (await owner('POST', '/keys', { mode: 'test', unit_id: S.livraison })).body.secret_key;
  const done = await owner('DELETE', `/units/${S.livraison}`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(done.body.archived_at);
  assert.ok(!(await units()).data.some((u) => u.id === S.livraison), 'le service archivé disparaît de la liste');
  assert.equal((await api('GET', '/v1/balance', { token: sk })).status, 401, 'les clés du service sont révoquées');
  assert.equal((await owner('POST', '/payment-links', { amount: 1000, currency: 'USD', unit_id: S.livraison })).body.error?.code, 'unit_archived');
  assert.equal((await owner('POST', '/units', { name: 'Livraisons' })).status, 201, 'le nom redevient disponible');
});
