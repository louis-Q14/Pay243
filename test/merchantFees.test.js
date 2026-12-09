// Frais propres à chaque marchand (compte entreprise) : commission, protection des achats, retraits, marge de change.
// Un frais non réglé suit la valeur de la plateforme, qui reste celle des comptes particuliers.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.RATE_LIMIT_AUTH = '1000';
process.env.RATE_LIMIT_OTP = '1000';
process.env.RATE_LIMIT_MONEY = '1000';
const SUPER_KEY = 'adm_test_fees_super_0123456789abc';
const ADMIN_KEY = 'adm_test_fees_admin_0123456789abc';
process.env.ADMIN_KEYS = `chef:${SUPER_KEY},amani:${ADMIN_KEY}:admin`;

const { openDb, closeDb, q } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { createTxn, move, getWallet, systemWallet } = await import('../src/ledger.js');

let server; let base;
before(async () => { await openDb({}); server = createApp().listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.close(); await closeDb(); });

async function api(method, path, { token, body, headers } = {}) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}
const chef = (method, path, body) => api(method, `/v1/admin${path}`, { token: SUPER_KEY, body });
const idem = () => ({ 'Idempotency-Key': crypto.randomUUID() });

let seq = 0;
async function register(body) {
  seq += 1;
  const email = `${body.full_name.toLowerCase().replace(/[^a-z]+/g, '.')}${seq}@test.cd`;
  if (body.account_type === 'business') {
    body.business = { rccm: `CD/KNG/RCCM/24-B-8${String(seq).padStart(4, '0')}`, address: '1, avenue du Port, Gombe', city: 'Kinshasa', phone: '0812345678', email: `contact${seq}@frais.cd`, fax: '0812345679', website: 'www.frais.cd' };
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
async function credit(ownerType, ownerId, currency, amount) {
  const w = await getWallet(ownerType, ownerId, currency);
  const t = await createTxn({ type: 'topup', status: 'succeeded', amount, currency, method: 'mobile_money', from_wallet: (await systemWallet('float_mpesa', currency)).id, to_wallet: w.id });
  await move(t.id, t.from_wallet, w.id, amount);
}

/** Deux boutiques (l'une aura ses frais propres, l'autre non) et une acheteuse avec 1 000 $. */
const S = {};
async function setup() {
  if (S.buyer) return S;
  for (const [k, name] of [['own', 'Boutique Frais Propres'], ['std', 'Boutique Standard']]) {
    const seller = await register({ account_type: 'business', business_name: name, full_name: `Vendeur ${k === 'own' ? 'Kasongo' : 'Ilunga'}`, password: 'motdepasse7', pin: '7391' });
    const m = (await api('GET', '/v1/merchants/me', { token: seller.token })).body;
    assert.equal((await chef('POST', `/merchants/${m.id}/access`, { action: 'enable', reason: 'Dossier vérifié' })).status, 200);
    const key = await api('POST', '/v1/merchants/me/keys', { token: seller.token, body: { mode: 'test' } });
    S[k] = { token: seller.token, id: m.id, sk: key.body.secret_key };
  }
  const buyer = await register({ full_name: 'Esther Kalala', password: 'motdepasse8', pin: '6284' });
  await credit('user', buyer.user.id, 'USD', 100000);
  Object.assign(S, { buyer: buyer.token });
  return S;
}
async function buy(shop, amount) {
  const pay = await api('POST', '/v1/payments', { token: shop.sk, body: { amount, currency: 'USD', description: 'Achat test frais' } });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  const paid = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { token: S.buyer, body: { method: 'wallet', pin: '6284' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  return (await api('GET', `/v1/payments/${pay.body.id}`, { token: shop.sk })).body;
}

test('frais du marchand : sans réglage propre, il suit la plateforme', async () => {
  await setup();
  const r = await chef('GET', `/merchants/${S.own.id}/fees`);
  assert.equal(r.status, 200, `GET /v1/admin/merchants/:id/fees (src/routes/admin.js) : ${JSON.stringify(r.body)}`);
  const by = Object.fromEntries(r.body.data.map((f) => [f.key, f]));
  assert.deepEqual(Object.keys(by).sort(), ['merchant_percent', 'protection_percent', 'spread_percent', 'withdrawal_percent']);
  assert.equal(by.merchant_percent.own, null);
  assert.equal(by.merchant_percent.value, 2.5, 'commission de la plateforme : 2,5 %');
  const list = (await chef('GET', '/merchants')).body.data.find((m) => m.id === S.own.id);
  assert.ok(Array.isArray(list.fees) && list.fees.every((f) => f.own === null), 'la liste des marchands montre leurs frais');
  assert.equal('fee_overrides' in list, false);
});

test('frais du marchand : réglage réservé au super administrateur, motif obligatoire, valeurs vérifiées champ par champ', async () => {
  await setup();
  const put = (token, body) => api('PUT', `/v1/admin/merchants/${S.own.id}/fees`, { token, body });
  assert.equal((await put(ADMIN_KEY, { fees: { merchant_percent: 1 }, reason: 'Accord commercial' })).status, 403);
  const noReason = await put(SUPER_KEY, { fees: { merchant_percent: 1 } });
  assert.equal(noReason.body.error?.code, 'reason_required');
  assert.equal(noReason.body.error?.details?.field, 'reason', 'le champ fautif est désigné');
  const tooHigh = await put(SUPER_KEY, { fees: { merchant_percent: 16 }, reason: 'Accord commercial' });
  assert.equal(tooHigh.body.error?.code, 'invalid_fee');
  assert.equal(tooHigh.body.error?.details?.field, 'merchant_percent');
  assert.equal((await put(SUPER_KEY, { fees: { taux_secret: 1 }, reason: 'Accord commercial' })).body.error?.code, 'unknown_fee');
  assert.equal((await put(SUPER_KEY, { fees: {}, reason: 'Accord commercial' })).body.error?.code, 'nothing_to_update');
  assert.equal((await api('PUT', '/v1/admin/merchants/mch_inconnu/fees', { token: SUPER_KEY, body: { fees: { merchant_percent: 1 }, reason: 'Accord commercial' } })).status, 404);
});

test('frais du marchand : appliqués à ce marchand seulement (commission, protection, retraits, change), journalisés', async () => {
  await setup();
  const r = await chef('PUT', `/merchants/${S.own.id}/fees`, { fees: { merchant_percent: 1, protection_percent: 0, withdrawal_percent: 0.5, spread_percent: '2,5' }, reason: 'Accord commercial grand compte' });
  assert.equal(r.status, 200, `PUT /v1/admin/merchants/:id/fees : ${JSON.stringify(r.body)}`);
  const by = Object.fromEntries(r.body.data.map((f) => [f.key, f]));
  assert.equal(by.merchant_percent.own, 1);
  assert.equal(by.spread_percent.value, 2.5, 'virgule décimale acceptée');
  const audit = await q.get("SELECT details FROM admin_audit WHERE action='merchant.fees' AND target=? ORDER BY created_at DESC LIMIT 1", S.own.id);
  assert.ok(audit, 'changement journalisé');

  // Paiement de 50 $ : commission 1 % et pas de protection chez ce marchand ; 2,5 % et 1,2 % chez l'autre.
  const own = await buy(S.own, 5000);
  assert.equal(own.fee, 50, 'commission propre : 1 %');
  assert.equal(own.protection_fee || 0, 0, 'protection propre : 0 %');
  const std = await buy(S.std, 5000);
  assert.equal(std.fee, 125, 'l’autre marchand garde la commission de la plateforme');
  assert.equal(std.protection_fee, 60, 'et la protection de la plateforme');

  // Ce que voit l'acheteur avant de payer : le taux de protection de ce marchand.
  const pay = await api('POST', '/v1/payments', { token: S.own.sk, body: { amount: 5000, currency: 'USD' } });
  const view = (await api('GET', `/v1/checkout/${pay.body.id}`, { token: S.buyer })).body;
  assert.equal(view.customer.protection_percent, 0);
  assert.equal(view.customer.protection_fee, 0);

  // Espace marchand et wallet de l'entreprise : ses frais ; compte particulier : ceux de la plateforme.
  const me = (await api('GET', '/v1/merchants/me', { token: S.own.token })).body;
  assert.equal(me.fees.percent, 1);
  assert.equal(me.fees.withdrawal_percent, 0.5);
  assert.equal((await api('GET', '/v1/wallets', { token: S.own.token })).body.fx.spread_percent, 2.5);
  assert.equal((await api('GET', '/v1/wallets', { token: S.std.token })).body.fx.spread_percent, 1);
  assert.equal((await api('GET', '/v1/wallets', { token: S.buyer })).body.fx.spread_percent, 1, 'compte particulier : marge de la plateforme');

  // Retrait Mobile Money depuis le compte de l'entreprise : 0,5 % au lieu de 1 %.
  const wd = await api('POST', '/v1/withdrawals', { token: S.own.token, headers: idem(), body: { phone: '0812345678', currency: 'USD', amount: 2000, pin: '7391' } });
  assert.equal(wd.status, 202, JSON.stringify(wd.body));
  assert.equal(wd.body.fee, 10, 'frais de retrait propres : 0,5 % de 20 $');
  const wdStd = await api('POST', '/v1/withdrawals', { token: S.std.token, headers: idem(), body: { phone: '0812345678', currency: 'USD', amount: 2000, pin: '7391' } });
  assert.equal(wdStd.body.fee, 20, 'l’autre marchand : 1 %');

  // Conversion depuis le compte de l'entreprise : marge propre de 2,5 %.
  const cv = await api('POST', '/v1/conversions', { token: S.own.token, headers: idem(), body: { from_currency: 'USD', to_currency: 'CDF', amount: 1000, pin: '7391' } });
  assert.equal(cv.status, 201, JSON.stringify(cv.body));
  const t = await q.get('SELECT metadata FROM transactions WHERE id=?', cv.body.id);
  assert.equal(JSON.parse(t.metadata).spread_percent, 2.5);
});

test('frais du marchand : un champ vidé revient à la valeur de la plateforme', async () => {
  await setup();
  const r = await chef('PUT', `/merchants/${S.own.id}/fees`, { fees: { merchant_percent: null, protection_percent: null, withdrawal_percent: null, spread_percent: null }, reason: 'Fin de l’accord commercial' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.data.every((f) => f.own === null));
  assert.equal((await q.get('SELECT fee_overrides FROM merchants WHERE id=?', S.own.id)).fee_overrides, null);
  assert.equal((await buy(S.own, 5000)).fee, 125);
});
