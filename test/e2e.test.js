// Tests de bout en bout : wallet, Mobile Money (simulé), cartes, API marchands, webhooks signés, remboursements.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

process.env.MOCK_DELAY_MS = '30';
process.env.RATE_LIMIT_AUTH = '1000'; // la suite enchaîne beaucoup d'inscriptions et de connexions
process.env.RATE_LIMIT_OTP = '1000';
process.env.RATE_LIMIT_KYC_UPLOAD = '1000';
process.env.RATE_LIMIT_LOGIN_ACCOUNT = '1000';
process.env.RATE_LIMIT_MONEY = '1000';
process.env.SIMSWAP_MOCK_SWAPPED = '+243851234567'; // SIM « changée » pour le pilote simulé
const ADMIN_KEY = 'adm_test_0123456789abcdefghijkl';
const ADMIN_ROLE_KEY = 'adm_admin_0123456789abcdefghij';
const SUPPORT_KEY = 'adm_support_0123456789abcdefgh';
process.env.ADMIN_KEYS = `conformite:${ADMIN_KEY},Amani Admin:${ADMIN_ROLE_KEY}:admin,Sam Support:${SUPPORT_KEY}:support`;
const fs = await import('node:fs');
const os = await import('node:os');
const pathMod = await import('node:path');
process.env.KYC_STORAGE_DIR = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'kw-kyc-test-'));

const { openDb, closeDb, q } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { auditLedger } = await import('../src/ledger.js');
const { deliverDue } = await import('../src/services/webhooks.js');
const { cardProcessor } = await import('../src/providers/cards/index.js');
const { isPrivateAddress } = await import('../src/netguard.js');
const { sweepPending, localDate, businessDay } = await import('../src/services/reconciliation.js');
const { handleProviderResult } = await import('../src/services/mobileMoney.js');

let server; let base; let hookServer; let hookUrl;
const hooks = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, { token, body, headers = {} } = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
}

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(20); }
  throw new Error('timeout');
}

const state = {};
const DEVICE_A = 'device-alice-0001-test';

const emailOf = (name) => `${name.toLowerCase().normalize('NFD').replace(/[^a-z]+/g, '.')}@test.cd`;

/** Inscription en deux étapes : code envoyé par email (exposé en sandbox) puis création du compte. */
/** Par défaut, le compte est considéré comme validé par l'équipe (activate: false pour tester un compte non activé). */
let rccmSeq = 0;
const businessOf = (name) => ({ rccm: `CD/KNG/RCCM/24-B-${String(++rccmSeq).padStart(5, '0')}`, address: '12, avenue du Commerce, Gombe', city: 'Kinshasa', phone: '0812345678', email: `contact${rccmSeq}@${String(name || 'entreprise').toLowerCase().replace(/[^a-z]/g, '')}.cd`, fax: '0812345679', website: 'www.entreprise.cd' });
// Informations désormais obligatoires à l'inscription : téléphone, 3 questions de sécurité, contact d'urgence (+ RCCM pour une entreprise).
let phoneSeq = 0;
const SECURITY = [['birth_city', 'Kinshasa'], ['first_school', 'Lycée Wima'], ['mother_maiden', 'Mbuyi']].map(([question, answer]) => ({ question, answer, answer_confirm: answer }));
const emergencyOf = (n) => ({ full_name: 'Contact Urgence', address: '1, avenue de la Paix, Kinshasa', phone: `0899${String(n).padStart(6, '0')}`, email: `urgence${n}@proche.cd`, relation: 'Parent' });
const RCCM_PDF = Buffer.from('%PDF-1.4\n%%EOF\n');

/** Espace marchand activé par l'équipe (back-office), puis clé API de test, comme un titulaire après activation. */
async function openMerchant(token, { direct = false } = {}) {
  const m = (await api('GET', '/v1/merchants/me', { token })).body;
  const en = await api('POST', `/v1/admin/merchants/${m.id}/access`, { token: ADMIN_KEY, body: { action: 'enable', reason: 'Dossier entreprise vérifié' } });
  assert.equal(en.status, 200, JSON.stringify(en.body));
  if (direct) { const { issueKey } = await import('../src/services/merchants.js'); return issueKey(m.id, 'test'); }
  const k = await api('POST', '/v1/merchants/me/keys', { token, body: { mode: 'test' } });
  assert.equal(k.status, 201, JSON.stringify(k.body));
  return k.body.secret_key;
}

async function register({ activate = true, ...body }) {
  if (body.account_type === 'business' && body.business === undefined) body.business = businessOf(body.business_name);
  phoneSeq += 1;
  if (body.phone === undefined) body.phone = `0898${String(phoneSeq).padStart(6, '0')}`;
  if (body.security_questions === undefined) body.security_questions = SECURITY;
  if (body.emergency_contact === undefined) body.emergency_contact = emergencyOf(phoneSeq);
  const email = body.email || emailOf(body.full_name);
  const otp = await api('POST', '/v1/auth/otp', { body: { email, purpose: 'register' } });
  assert.equal(otp.status, 201, JSON.stringify(otp.body));
  assert.equal(otp.body.channel, 'email');
  assert.match(otp.body.sandbox_code, /^\d{6}$/);
  const r = await api('POST', '/v1/auth/register', { body: { account_type: 'personal', ...body, email, otp_code: otp.body.sandbox_code } });
  if (activate && r.status === 201) await q.run('UPDATE users SET activated_at=? WHERE id=?', new Date().toISOString(), r.body.user.id);
  if (r.status === 201 && body.account_type === 'business') {
    const up = await fetch(`${base}/v1/me/business-document`, { method: 'POST', headers: { Authorization: `Bearer ${r.body.token}`, 'Content-Type': 'application/pdf' }, body: RCCM_PDF });
    assert.equal(up.status, 201, 'document RCCM envoyé');
  }
  return r;
}

before(async () => {
  // Par défaut : PostgreSQL embarqué (PGlite) en mémoire. TEST_DATABASE_URL : vrai serveur PostgreSQL
  // (pool de connexions, verrous réellement concurrents). La base est vidée : elle doit être dédiée aux tests.
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    assert.match(new URL(url).pathname, /test/i, 'TEST_DATABASE_URL doit viser une base dont le nom contient "test" (elle est réinitialisée).');
    const { default: pg } = await import('pg');
    const c = new pg.Client(url);
    await c.connect();
    await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await c.end();
  }
  await openDb(url ? { url } : {});
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  hookServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { hooks.push({ raw, sig: req.headers['pay243-signature'] }); res.end('ok'); });
  }).listen(0);
  hookUrl = `http://127.0.0.1:${hookServer.address().port}/hooks`;
});

after(async () => { server.close(); hookServer.close(); await closeDb(); fs.rmSync(process.env.KYC_STORAGE_DIR, { recursive: true, force: true }); });

test('page de paiement integrable par SOMBATEKA uniquement, le reste interdit en cadre', async () => {
  const page = await fetch(`${base}/checkout/pay_test`);
  const csp = page.headers.get('content-security-policy') || '';
  assert.match(csp, /frame-ancestors 'self' https:\/\/sombateka\.com https:\/\/www\.sombateka\.com/);
  assert.equal(page.headers.get('x-frame-options'), null);
  const wallet = await fetch(`${base}/app`);
  assert.equal(wallet.headers.get('x-frame-options'), 'DENY');
  assert.match(wallet.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
});

test('inscription par email et wallets CDF/USD créés', async () => {
  const a = await register({ email: 'Grace.Mbuyi@Test.cd', phone: '0812345678', full_name: 'Grace Mbuyi', password: 'motdepasse1', pin: '2580', device_id: DEVICE_A });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(a.body.user.email, 'grace.mbuyi@test.cd'); // normalisé en minuscules
  assert.equal(a.body.user.email_verified, true);
  assert.equal(a.body.user.account_type, 'personal');
  assert.equal(a.body.user.phone, '+243812345678');
  assert.equal(a.body.user.operator, 'mpesa');
  assert.equal(a.body.merchant, undefined);
  state.alice = a.body.token;
  const b = await register({ phone: '+243 97 111 2222', full_name: 'Patrick Ilunga', password: 'motdepasse2', pin: '9137' });
  state.bob = b.body.token;
  // Email déjà utilisé (quelle que soit la casse) : refusé dès l'envoi du code et à l'inscription
  const dupOtp = await api('POST', '/v1/auth/otp', { body: { email: 'GRACE.MBUYI@test.cd' } });
  assert.equal(dupOtp.status, 409);
  assert.equal(dupOtp.body.error.code, 'email_taken');
  const dup = await api('POST', '/v1/auth/register', { body: { account_type: 'personal', email: 'grace.mbuyi@test.cd', full_name: 'X Y Z', password: 'motdepasse1', pin: '2580', otp_code: '123456' } });
  assert.equal(dup.status, 409);
  // Numéro déjà associé à un autre compte
  const dupPhone = await register({ email: 'autre@test.cd', phone: '0812345678', full_name: 'Autre Personne', password: 'motdepasse1', pin: '2580' });
  assert.equal(dupPhone.body.error.code, 'phone_taken');
  const w = await api('GET', '/v1/wallets', { token: state.alice });
  assert.deepEqual(w.body.data.map((x) => x.currency), ['CDF', 'USD']);
});

test('type de compte obligatoire, email valide exigé', async () => {
  const base1 = { email: 'type@test.cd', full_name: 'Sans Type', password: 'motdepasse3', pin: '4826', otp_code: '123456' };
  assert.equal((await api('POST', '/v1/auth/register', { body: base1 })).body.error.code, 'invalid_account_type');
  assert.equal((await api('POST', '/v1/auth/register', { body: { ...base1, account_type: 'vip' } })).body.error.code, 'invalid_account_type');
  assert.equal((await api('POST', '/v1/auth/otp', { body: { email: 'pas-un-email' } })).body.error.code, 'invalid_email');
  const biz = await api('POST', '/v1/auth/register', { body: { ...base1, account_type: 'business' } });
  assert.equal(biz.body.error.code, 'invalid_business_name');
});

test('compte entreprise : RCCM, adresse, contact, fax et site web obligatoires', async () => {
  const base = { account_type: 'business', business_name: 'Kin Bureautique', full_name: 'Aline Ngalula', password: 'motdepasse8', pin: '6402' };
  const without = await register({ ...base, email: 'sans.rccm@kinbureau.cd', business: { ...businessOf('x'), rccm: '' } });
  assert.equal(without.body.error.code, 'invalid_rccm');
  const noPhone = await register({ ...base, email: 'sans.tel@kinbureau.cd', business: { ...businessOf('x'), phone: 'abc' } });
  assert.equal(noPhone.body.error.code, 'invalid_business_phone');
  const badSite = await register({ ...base, email: 'site@kinbureau.cd', business: { ...businessOf('x'), website: 'pas un site' } });
  assert.equal(badSite.body.error.code, 'invalid_website');

  const profile = { ...businessOf('kinbureau'), rccm: 'cd/kng/rccm/23-b-07777', fax: '+243 81 000 0000', website: 'kinbureau.cd' };
  const ok = await register({ ...base, email: 'aline@kinbureau.cd', business: profile });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const m = await api('GET', '/v1/merchants/me', { token: ok.body.token });
  assert.equal(m.body.business.rccm, 'CD/KNG/RCCM/23-B-07777');
  assert.equal(m.body.business.city, 'Kinshasa');
  assert.equal(m.body.business.fax, '+243 81 000 0000');
  assert.equal(m.body.business.website, 'https://kinbureau.cd/');

  const dup = await register({ ...base, email: 'autre@kinbureau.cd', business: { ...businessOf('y'), rccm: 'CD/KNG/RCCM/23-B-07777' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error.code, 'rccm_taken');
});

test('compte entreprise : espace marchand non activé par défaut, activé sur demande par l\'équipe', async () => {
  const r = await register({ account_type: 'business', email: 'contact@kinmode.cd', business_name: 'Kin Mode SARL', full_name: 'Mamie Lukusa', password: 'motdepasse7', pin: '6291' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.user.account_type, 'business');
  assert.match(r.body.user.phone, /^\+243\d{9}$/); // téléphone obligatoire
  assert.equal(r.body.merchant.name, 'Kin Mode SARL');
  assert.equal(r.body.merchant.secret_key, undefined); // plus de clé API à l'inscription
  assert.equal(r.body.merchant.access.status, 'none');
  const tok = r.body.token;
  const m = await api('GET', '/v1/merchants/me', { token: tok });
  assert.equal(m.body.id, r.body.merchant.id);
  assert.equal(m.body.access.enabled, false);
  assert.equal(m.body.api_keys.length, 0);
  // Rien n'est possible avant l'activation par l'équipe
  for (const [method, path, body] of [['POST', '/v1/merchants/me/keys', { mode: 'test' }], ['POST', '/v1/merchants/me/payment-links', { amount: 1000, currency: 'USD' }],
    ['GET', '/v1/merchants/me/payments'], ['PATCH', '/v1/merchants/me', { webhook_url: null }], ['POST', '/v1/merchants/me/webhook-secret', {}]]) {
    const x = await api(method, path, { token: tok, body });
    assert.equal(x.status, 403, `${path} ${JSON.stringify(x.body)}`);
    assert.equal(x.body.error.code, 'merchant_not_enabled');
  }
  // Demande d'activation, visible dans le back-office
  const ask = await api('POST', '/v1/merchants/me/access-request', { token: tok, body: { message: 'Vente de pagnes et de robes, boutique à Gombe' } });
  assert.equal(ask.status, 200, JSON.stringify(ask.body));
  assert.equal(ask.body.access.status, 'requested');
  assert.equal((await api('POST', '/v1/merchants/me/access-request', { token: tok })).body.error.code, 'access_already_requested');
  assert.equal((await api('POST', '/v1/merchants/me/keys', { token: tok, body: {} })).body.error.code, 'merchant_not_enabled');
  const pending = await api('GET', '/v1/admin/merchants?access=requested', { token: ADMIN_KEY });
  assert.ok(pending.body.summary.requested >= 1);
  assert.ok(pending.body.data.some((x) => x.id === m.body.id && x.access_request.includes('Gombe')));
  const access = (body) => api('POST', `/v1/admin/merchants/${m.body.id}/access`, { token: ADMIN_KEY, body });
  assert.equal((await access({ action: 'enable' })).body.error.code, 'reason_required');
  assert.equal((await access({ action: 'disable', reason: 'Pas encore activé' })).body.error.code, 'invalid_access_status');
  // Refus, puis nouvelle demande, puis activation
  assert.equal((await access({ action: 'reject', reason: 'RCCM illisible, merci de le renvoyer' })).status, 200);
  const refused = (await api('GET', '/v1/merchants/me', { token: tok })).body.access;
  assert.equal(refused.status, 'rejected'); assert.equal(refused.note, 'RCCM illisible, merci de le renvoyer');
  assert.equal((await api('POST', '/v1/merchants/me/access-request', { token: tok, body: { message: 'RCCM renvoyé au support' } })).body.access.status, 'requested');
  assert.equal((await access({ action: 'enable', reason: 'Dossier entreprise vérifié' })).status, 200);
  assert.equal((await api('GET', '/v1/merchants/me', { token: tok })).body.access.enabled, true);
  const key = await api('POST', '/v1/merchants/me/keys', { token: tok, body: { mode: 'test' } });
  assert.match(key.body.secret_key, /^sk_test_/);
  assert.equal((await api('POST', '/v1/payments', { token: key.body.secret_key, body: { amount: 1000, currency: 'USD' } })).status, 201);
  // Désactivation : l'API refuse aussitôt la clé ; le motif est montré au titulaire
  assert.equal((await access({ action: 'disable', reason: 'Contrôle de conformité en cours' })).status, 200);
  assert.equal((await api('POST', '/v1/payments', { token: key.body.secret_key, body: { amount: 1000, currency: 'USD' } })).body.error.code, 'merchant_not_enabled');
  assert.equal((await api('GET', '/v1/merchants/me', { token: tok })).body.access.note, 'Contrôle de conformité en cours');
  assert.equal((await access({ action: 'enable', reason: 'Contrôle terminé' })).status, 200);
  assert.equal((await api('POST', '/v1/payments', { token: key.body.secret_key, body: { amount: 1000, currency: 'USD' } })).status, 201);
  const audit = (await api('GET', '/v1/admin/audit?action=merchant.', { token: ADMIN_KEY })).body.data;
  assert.ok(['merchant.reject', 'merchant.enable', 'merchant.disable'].every((a) => audit.some((x) => x.action === a && x.target === m.body.id)));
  state.bizToken = tok;
});

test('connexion par email ; numéro Mobile Money demandé seulement quand il manque', async () => {
  const login = await api('POST', '/v1/auth/login', { body: { identifier: 'CONTACT@kinmode.cd', password: 'motdepasse7' } });
  assert.equal(login.status, 403); // aucun appareil fourni : code de vérification
  assert.equal(login.body.error.details.channel, 'email');
  assert.match(login.body.error.message, /par email à co•••@kinmode\.cd/);
  const ok = await api('POST', '/v1/auth/login', { body: { email: 'contact@kinmode.cd', password: 'motdepasse7', otp_code: login.body.error.details.sandbox_code } });
  assert.equal(ok.status, 200);
  const wrong = await api('POST', '/v1/auth/login', { body: { identifier: 'contact@kinmode.cd', password: 'mauvais-mdp' } });
  assert.equal(wrong.body.error.code, 'invalid_credentials');
  const withPhone = await api('POST', '/v1/topups', { token: state.bizToken, body: { amount: 1000, currency: 'CDF', phone: '0821234500' } });
  assert.equal(withPhone.status, 202);
});

test('OTP : inscription refusée sans code valide, essais limités, renvoi temporisé', async () => {
  const body = { account_type: 'personal', email: 'jeanne.kabila@test.cd', full_name: 'Jeanne Kabila', password: 'motdepasse3', pin: '4826', phone: '0987770001', security_questions: SECURITY, emergency_contact: emergencyOf(9001) };
  const none = await api('POST', '/v1/auth/register', { body });
  assert.equal(none.status, 400);
  assert.equal(none.body.error.code, 'invalid_otp');
  const otp = await api('POST', '/v1/auth/otp', { body: { email: body.email } });
  assert.equal(otp.status, 201);
  const tooSoon = await api('POST', '/v1/auth/otp', { body: { email: body.email } });
  assert.equal(tooSoon.status, 429);
  assert.equal(tooSoon.body.error.code, 'otp_too_soon');
  const wrong = otp.body.sandbox_code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    const r = await api('POST', '/v1/auth/register', { body: { ...body, otp_code: wrong } });
    assert.equal(r.body.error.code, 'invalid_otp');
  }
  const locked = await api('POST', '/v1/auth/register', { body: { ...body, otp_code: otp.body.sandbox_code } });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error.code, 'otp_locked');
  assert.equal((await q.get('SELECT COUNT(*) AS n FROM users WHERE email=?', 'jeanne.kabila@test.cd')).n, 0);
  // Seul un HMAC du code est stocké
  assert.ok(!JSON.stringify(await q.all('SELECT * FROM otp_codes')).includes(`"${otp.body.sandbox_code}"`));
});

test('connexion par téléphone : appareil connu direct, nouvel appareil -> code par email puis appareil de confiance', async () => {
  const known = await api('POST', '/v1/auth/login', { body: { phone: '0812345678', password: 'motdepasse1', device_id: DEVICE_A } });
  assert.equal(known.status, 200);
  assert.ok(known.body.token);

  const badPwd = await api('POST', '/v1/auth/login', { body: { phone: '0812345678', password: 'mauvais!!', device_id: 'device-inconnu-9999' } });
  assert.equal(badPwd.status, 401); // aucun SMS envoyé sans le bon mot de passe

  const newDev = { phone: '0812345678', password: 'motdepasse1', device_id: 'device-alice-telephone-2' };
  const challenge = await api('POST', '/v1/auth/login', { body: newDev });
  assert.equal(challenge.status, 403);
  assert.equal(challenge.body.error.code, 'otp_required');
  const code = challenge.body.error.details.sandbox_code;
  assert.match(code, /^\d{6}$/);
  const ok = await api('POST', '/v1/auth/login', { body: { ...newDev, otp_code: code } });
  assert.equal(ok.status, 200);
  const again = await api('POST', '/v1/auth/login', { body: newDev });
  assert.equal(again.status, 200, 'appareil désormais de confiance');

  const noDevice = await api('POST', '/v1/auth/login', { body: { phone: '0812345678', password: 'motdepasse1' } });
  assert.equal(noDevice.body.error.code, 'otp_required');

  // Page de paiement : code exigé à chaque connexion, même depuis un appareil de confiance.
  const checkout = { ...newDev, context: 'checkout' };
  const ch = await api('POST', '/v1/auth/login', { body: checkout });
  assert.equal(ch.status, 403);
  assert.equal(ch.body.error.code, 'otp_required');
  const loginCode = await api('POST', '/v1/auth/login', { body: { ...checkout, otp_code: code } });
  assert.equal(loginCode.status, 400, 'un code de connexion ne sert pas pour le paiement');
  const paid = await api('POST', '/v1/auth/login', { body: { ...checkout, otp_code: ch.body.error.details.sandbox_code } });
  assert.equal(paid.status, 200);
  const again2 = await api('POST', '/v1/auth/login', { body: newDev });
  assert.equal(again2.status, 200, 'connexion normale inchangée sur un appareil de confiance');
});

test('recharge M-Pesa (simulée) créditée après confirmation', async () => {
  const t = await api('POST', '/v1/topups', { token: state.alice, body: { amount: 20000, currency: 'USD' } });
  assert.equal(t.status, 202);
  assert.equal(t.body.status, 'pending');
  assert.equal(t.body.operator, 'mpesa');
  await waitFor(async () => (await api('GET', `/v1/transactions/${t.body.id}`, { token: state.alice })).body.status === 'succeeded');
  const w = await api('GET', '/v1/wallets', { token: state.alice });
  assert.equal(w.body.data.find((x) => x.currency === 'USD').balance, 20000);
});

test('recharge Airtel refusée par le client -> wallet non crédité', async () => {
  const t = await api('POST', '/v1/topups', { token: state.bob, body: { amount: 500000, currency: 'CDF', phone: '0970000000' } });
  assert.equal(t.body.operator, 'airtel');
  const done = await waitFor(async () => { const r = await api('GET', `/v1/transactions/${t.body.id}`, { token: state.bob }); return r.body.status !== 'pending' && r.body; });
  assert.equal(done.status, 'failed');
  assert.match(done.failure_reason, /refusé/);
});

test('opérateur incohérent avec le numéro rejeté', async () => {
  const t = await api('POST', '/v1/topups', { token: state.bob, body: { amount: 1000, currency: 'USD', phone: '0971112222', operator: 'orange' } });
  assert.equal(t.status, 400);
  assert.equal(t.body.error.code, 'operator_mismatch');
});

test('transfert P2P avec PIN + idempotence', async () => {
  const bad = await api('POST', '/v1/transfers', { token: state.alice, body: { to_phone: '0971112222', amount: 1000, currency: 'USD', pin: '0000' } });
  assert.equal(bad.status, 401);
  const key = crypto.randomUUID();
  const body = { to_phone: '0971112222', amount: 2500, currency: 'USD', pin: '2580', note: 'Loyer' };
  const t1 = await api('POST', '/v1/transfers', { token: state.alice, body, headers: { 'Idempotency-Key': key } });
  const t2 = await api('POST', '/v1/transfers', { token: state.alice, body, headers: { 'Idempotency-Key': key } });
  assert.equal(t1.status, 201);
  assert.equal(t2.body.id, t1.body.id);
  const w = await api('GET', '/v1/wallets', { token: state.bob });
  assert.equal(w.body.data.find((x) => x.currency === 'USD').balance, 2500);
});

test('transfert vers une adresse email', async () => {
  const t = await api('POST', '/v1/transfers', { token: state.bob, body: { to: 'Grace.Mbuyi@test.cd', amount: 500, currency: 'USD', pin: '9137' } });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const unknown = await api('POST', '/v1/transfers', { token: state.bob, body: { to: 'personne@nulle-part.cd', amount: 100, currency: 'USD', pin: '9137' } });
  assert.equal(unknown.body.error.code, 'recipient_not_found');
  const back = await api('POST', '/v1/transfers', { token: state.alice, body: { to_email: 'patrick.ilunga@test.cd', amount: 500, currency: 'USD', pin: '2580' } });
  assert.equal(back.status, 201);
});

test('SIM changée récemment : retrait, envoi et paiement wallet bloqués, recharge permise, alerte unique', async () => {
  const { outbox } = await import('../src/providers/email/index.js');
  const r = await register({ email: 'sifa.mwamba@test.cd', phone: '0851234567', full_name: 'Sifa Mwamba', password: 'motdepasse5', pin: '4826' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const sifa = r.body.token;
  assert.equal((await api('POST', '/v1/transfers', { token: state.alice, body: { to_email: 'sifa.mwamba@test.cd', amount: 1000, currency: 'USD', pin: '2580' } })).status, 201);
  const usd = async () => (await api('GET', '/v1/wallets', { token: sifa })).body.data.find((x) => x.currency === 'USD').balance;

  // Mauvais PIN : refusé comme d'habitude, sans révéler le blocage SIM
  const badPin = await api('POST', '/v1/withdrawals', { token: sifa, body: { amount: 100, currency: 'USD', pin: '0000' } });
  assert.equal(badPin.status, 401);

  const w = await api('POST', '/v1/withdrawals', { token: sifa, body: { amount: 100, currency: 'USD', pin: '4826' } });
  assert.equal(w.status, 403);
  assert.equal(w.body.error.code, 'sim_swap_hold');
  assert.match(w.body.error.message, /72 h/);
  const t = await api('POST', '/v1/transfers', { token: sifa, body: { to_email: 'grace.mbuyi@test.cd', amount: 100, currency: 'USD', pin: '4826' } });
  assert.equal(t.body.error.code, 'sim_swap_hold');
  assert.equal(await usd(), 1000); // rien n'est sorti

  state.sifa = sifa; // paiement marchand depuis son wallet : vérifié dans le test marchand

  // Les recharges restent possibles : l'argent entre, il ne sort pas
  const top = await api('POST', '/v1/topups', { token: sifa, body: { amount: 500, currency: 'USD' } });
  assert.equal(top.status, 202, JSON.stringify(top.body));

  // Une seule alerte de sécurité malgré plusieurs tentatives
  const alerts = outbox.filter((m) => m.to === 'sifa.mwamba@test.cd' && /carte SIM/.test(m.subject));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /contactez immédiatement/);

  // Les autres comptes ne sont pas concernés
  const ok = await api('POST', '/v1/transfers', { token: state.alice, body: { to_email: 'sifa.mwamba@test.cd', amount: 100, currency: 'USD', pin: '2580' } });
  assert.equal(ok.status, 201);
});

test('SIM Swap Orange : jeton mis en cache, SIM changée, numéro non couvert, jeton expiré, panne', async () => {
  const { orangeSimSwap } = await import('../src/providers/simSwap/index.js');
  const calls = [];
  let tokens = 0; let revokeNext = false;
  const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push({ url: req.url, auth: req.headers.authorization, raw });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/token') {
        tokens += 1;
        return res.end(JSON.stringify({ token_type: 'Bearer', access_token: `tok${tokens}`, expires_in: 3600 }));
      }
      if (revokeNext) { revokeNext = false; res.statusCode = 401; return res.end('{"code":"UNAUTHENTICATED"}'); }
      const { phoneNumber, maxAge } = JSON.parse(raw);
      if (phoneNumber === '+990100000009') { res.statusCode = 503; return res.end('{"code":"UNAVAILABLE"}'); }
      if (phoneNumber === '+990100000404') { res.statusCode = 422; return res.end('{"code":"NOT_SUPPORTED"}'); }
      res.end(JSON.stringify({ swapped: phoneNumber === '+990100000001' && maxAge === 72 }));
    });
  }).listen(0);
  const root = `http://127.0.0.1:${fake.address().port}`;
  try {
    const p = orangeSimSwap({ clientId: 'id', clientSecret: 'secret', tokenUrl: `${root}/token`, baseUrl: `${root}/camara/playground/api`, timeoutMs: 2000 });
    // Playground : seuls les numéros fictifs +990 sont envoyés, jamais ceux des clients
    assert.equal(p.supports('+990100000000'), true);
    assert.equal(p.supports('+243851234567'), false);

    assert.deepEqual(await p.check({ phone: '+990100000000', maxAgeHours: 72 }), { swapped: false });
    assert.deepEqual(await p.check({ phone: '+990100000001', maxAgeHours: 72 }), { swapped: true });
    assert.equal(tokens, 1); // jeton réutilisé
    assert.equal(calls[0].auth, `Basic ${Buffer.from('id:secret').toString('base64')}`);
    assert.match(calls[0].raw, /grant_type=client_credentials/);
    assert.equal(calls[1].url, '/camara/playground/api/sim-swap/v1/check');
    assert.equal(calls[1].auth, 'Bearer tok1');

    assert.deepEqual(await p.check({ phone: '+990100000404', maxAgeHours: 72 }), { unsupported: true });
    revokeNext = true; // jeton révoqué : un nouveau est demandé, l'appel est rejoué une fois
    assert.deepEqual(await p.check({ phone: '+990100000000', maxAgeHours: 72 }), { swapped: false });
    assert.equal(tokens, 2);
    await assert.rejects(p.check({ phone: '+990100000009', maxAgeHours: 72 }), /HTTP 503/);

    // Réseau réel (hors Playground) : seuls les abonnés Orange RDC sont interrogés
    const live = orangeSimSwap({ clientId: 'id', clientSecret: 'secret', tokenUrl: `${root}/token`, baseUrl: `${root}/camara/api`, timeoutMs: 2000 });
    assert.equal(live.supports('+243851234567'), true);
    assert.equal(live.supports('+243812345678'), false); // Vodacom
    assert.equal(live.supports('+990100000000'), false);
  } finally { fake.close(); }
});

test('plafond KYC niveau 1 appliqué', async () => {
  const t = await api('POST', '/v1/transfers', { token: state.alice, body: { to_phone: '0971112222', amount: 15000, currency: 'USD', pin: '2580' } });
  assert.equal(t.status, 403);
  assert.equal(t.body.error.code, 'limit_per_transaction');
});

test('carte : tokenisation, enregistrement, recharge, refus', async () => {
  const tok = await api('POST', '/sandbox/cards/tokenize', { body: { number: '4242 4242 4242 4242', exp_month: 12, exp_year: 2030, cvc: '123' } });
  const card = await api('POST', '/v1/cards', { token: state.bob, body: { token: tok.body.token } });
  assert.equal(card.status, 201);
  assert.equal(card.body.last4, '4242');
  assert.ok(!JSON.stringify(card.body).includes('4242424242424242'));
  const top = await api('POST', '/v1/topups', { token: state.bob, body: { method: 'card', card_id: card.body.id, amount: 5000, currency: 'USD' } });
  assert.equal(top.status, 201);
  assert.equal(top.body.status, 'succeeded');
  const dtok = await api('POST', '/sandbox/cards/tokenize', { body: { number: '4000000000000002', exp_month: 1, exp_year: 2031, cvc: '123' } });
  const dcard = await api('POST', '/v1/cards', { token: state.bob, body: { token: dtok.body.token } });
  const fail = await api('POST', '/v1/topups', { token: state.bob, body: { method: 'card', card_id: dcard.body.id, amount: 5000, currency: 'USD' } });
  assert.equal(fail.status, 402);
});

test('conversion USD -> CDF', async () => {
  const c = await api('POST', '/v1/conversions', { token: state.bob, body: { from_currency: 'USD', to_currency: 'CDF', amount: 1000, pin: '9137' } });
  assert.equal(c.status, 201);
  assert.equal(c.body.metadata.to_amount, Math.floor(1000 * 2850 * 0.99));
});

test('marchand : création, paiement via wallet, webhook signé, remboursement', async () => {
  // Réservé aux comptes entreprise : Alice passe d'abord en compte entreprise
  assert.equal((await api('POST', '/v1/merchants', { token: state.alice, body: { name: 'Boutique Kin Mode' } })).body.error.code, 'business_only');
  assert.equal((await api('POST', '/v1/merchants/me/access-request', { token: state.alice })).body.error.code, 'business_only');
  const aliceId = (await api('GET', '/v1/me', { token: state.alice })).body.user.id;
  await q.run("UPDATE users SET account_type='business', business_document_at=? WHERE id=?", new Date().toISOString(), aliceId); // document RCCM reçu
  const m = await api('POST', '/v1/merchants', { token: state.alice, body: { name: 'Boutique Kin Mode', webhook_url: hookUrl } });
  assert.equal(m.status, 201, JSON.stringify(m.body));
  assert.equal(m.body.secret_key, undefined);
  assert.equal(m.body.access.status, 'requested'); // créer l'espace vaut demande d'activation
  state.sk = await openMerchant(state.alice);
  state.whsec = m.body.webhook_secret;

  const unauth = await api('POST', '/v1/payments', { body: { amount: 1000, currency: 'USD' } });
  assert.equal(unauth.status, 401);

  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 4000, currency: 'USD', description: 'Robe pagne wax', reference: 'CMD-1001', return_url: 'https://kinmode.cd/merci' } });
  assert.equal(pay.status, 201);
  assert.equal(pay.body.status, 'requires_payment');
  assert.match(pay.body.checkout_url, /\/checkout\/pay_/);

  const view = await api('GET', `/v1/checkout/${pay.body.id}`);
  assert.equal(view.body.merchant.name, 'Boutique Kin Mode');

  // SIM changée récemment (voir le test SIM) : le paiement depuis le wallet est refusé, le lien reste payable
  const blocked = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { token: state.sifa, body: { method: 'wallet', pin: '4826' } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'sim_swap_hold');

  const paid = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { token: state.bob, body: { method: 'wallet', pin: '9137' } });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.status, 'succeeded');

  const again = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { token: state.bob, body: { method: 'wallet', pin: '9137' } });
  assert.equal(again.status, 409);

  const got = await api('GET', `/v1/payments/${pay.body.id}`, { token: state.sk });
  assert.equal(got.body.fee, 100); // 2,5 % de commission, payés par le marchand
  assert.equal(got.body.protection_fee, 48); // 1,2 % de protection des achats, payés par l'acheteur en plus du prix
  assert.equal(got.body.net, 3900);

  await deliverDue();
  const hook = await waitFor(() => hooks.find((h) => JSON.parse(h.raw).type === 'payment.succeeded'));
  const { t, v1 } = Object.fromEntries(hook.sig.split(',').map((kv) => kv.split('=')));
  const expected = crypto.createHmac('sha256', state.whsec).update(`${t}.${hook.raw}`).digest('hex');
  assert.equal(v1, expected);

  const ref = await api('POST', `/v1/payments/${pay.body.id}/refunds`, { token: state.sk, body: { amount: 1500, reason: 'Taille indisponible' } });
  assert.equal(ref.status, 201);
  const after1 = await api('GET', `/v1/payments/${pay.body.id}`, { token: state.sk });
  assert.equal(after1.body.status, 'partially_refunded');
  const tooMuch = await api('POST', `/v1/payments/${pay.body.id}/refunds`, { token: state.sk, body: { amount: 5000 } });
  assert.equal(tooMuch.status, 400);
});

test('marchand : une entreprise ne verse pas ses ventes sur un wallet personnel, ses ventes sont déjà son solde', async () => {
  const before = await api('GET', '/v1/merchants/me', { token: state.alice });
  const sales = before.body.balances.find((b) => b.currency === 'USD').balance;
  assert.ok(sales >= 400);
  const wallet = async () => (await api('GET', '/v1/wallets', { token: state.alice })).body.data.find((w) => w.currency === 'USD').balance;
  assert.equal(await wallet(), sales);

  const t = await api('POST', '/v1/merchants/me/transfer-to-wallet', { token: state.alice, body: { currency: 'USD', amount: 400, pin: '2580' } });
  assert.equal(t.status, 409);
  assert.equal(t.body.error.code, 'single_account');
  assert.equal(await wallet(), sales);
  const noMerchant = await api('POST', '/v1/merchants/me/transfer-to-wallet', { token: state.bob, body: { currency: 'USD', amount: 100, pin: '9137' } });
  assert.equal(noMerchant.status, 404);
});

test('marchand : un envoi depuis le compte de l\'entreprise est suivi comme un versement de l\'espace marchand', async () => {
  const balance = async () => (await api('GET', '/v1/merchants/me', { token: state.alice })).body.balances.find((b) => b.currency === 'USD').balance;
  const b0 = await balance();
  const sent = await api('POST', '/v1/transfers', { token: state.alice, body: { to: '0971112222', amount: 400, currency: 'USD', pin: '2580' } });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.type, 'payout');
  assert.equal(await balance(), b0 - 400);
});

test('marchand : n° de vente rattachés aux paiements, suivi des entrées et sorties, export CSV', async () => {
  // Panier de deux ventes : les numéros ne sont connus qu'après le paiement, le marchand les rattache ensuite
  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 2000, currency: 'USD', description: 'Commande SOMBATEKA P243-1', reference: 'local-uuid-1' } });
  assert.deepEqual(pay.body.order_refs, []);
  assert.equal((await api('POST', `/v1/checkout/${pay.body.id}/pay`, { token: state.bob, body: { method: 'wallet', pin: '9137' } })).body.status, 'succeeded');
  const bad = await api('POST', `/v1/payments/${pay.body.id}`, { token: state.sk, body: { order_refs: ['ok', 'pas valide !'] } });
  assert.equal(bad.body.error.code, 'invalid_order_refs');
  const upd = await api('POST', `/v1/payments/${pay.body.id}`, { token: state.sk, body: { order_refs: ['514687-MHM-681749', '994807-IQT-953743', '514687-MHM-681749'], metadata: { canal: 'web' } } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.deepEqual(upd.body.order_refs, ['514687-MHM-681749', '994807-IQT-953743']);
  assert.equal(upd.body.metadata.canal, 'web');
  assert.equal(upd.body.amount, 2000); // montant et statut inchangés
  assert.equal(upd.body.status, 'succeeded');
  const byRef = await api('GET', '/v1/payments?order_ref=994807-IQT-953743', { token: state.sk });
  assert.deepEqual(byRef.body.data.map((p) => p.id), [pay.body.id]);
  assert.equal((await api('GET', '/v1/payments?order_ref=994807', { token: state.sk })).body.data.length, 0); // correspondance exacte
  // Paiement créé directement avec ses références
  const direct = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 500, currency: 'USD', order_refs: 'A-1, A-2' } });
  assert.deepEqual(direct.body.order_refs, ['A-1', 'A-2']);

  // Espace de suivi (session du titulaire) : recherche par n° de vente partiel
  const found = await api('GET', '/v1/merchants/me/payments?q=MHM-681', { token: state.alice });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.deepEqual(found.body.data.map((p) => p.id), [pay.body.id]);
  assert.equal(typeof found.body.data[0].payer.name, 'string'); // payeur wallet : nom affiché au marchand
  assert.equal(found.body.data[0].net, 1950);
  const paidOnly = await api('GET', '/v1/merchants/me/payments?status=paid&currency=USD', { token: state.alice });
  assert.ok(paidOnly.body.data.every((p) => ['succeeded', 'partially_refunded', 'refunded'].includes(p.status)));
  assert.ok(paidOnly.body.total >= 2);
  assert.equal((await api('GET', '/v1/merchants/me/payments?from=pas-une-date', { token: state.alice })).body.error.code, 'invalid_date');

  const detail = await api('GET', `/v1/merchants/me/payments/${pay.body.id}`, { token: state.alice });
  assert.equal(detail.body.operations[0].type, 'payment');
  assert.equal(detail.body.operations[0].status, 'succeeded');
  assert.ok(detail.body.webhooks.some((w) => w.type === 'payment.succeeded'));
  // Rattachement manuel depuis l'espace marchand
  const manual = await api('PATCH', `/v1/merchants/me/payments/${direct.body.id}`, { token: state.alice, body: { order_refs: ['A-1', 'A-3'] } });
  assert.deepEqual(manual.body.order_refs, ['A-1', 'A-3']);
  assert.equal((await api('GET', `/v1/merchants/me/payments/${pay.body.id}`, { token: state.bob })).status, 404); // pas de marchand

  // Sorties : remboursement (test précédent) et versement vers le wallet
  const outs = await api('GET', '/v1/merchants/me/outflows?currency=USD', { token: state.alice });
  assert.equal(outs.status, 200, JSON.stringify(outs.body));
  const kinds = outs.body.data.map((o) => o.kind);
  assert.ok(kinds.includes('refund') && kinds.includes('payout_wallet'), kinds.join(','));
  const refund = outs.body.data.find((o) => o.kind === 'refund');
  assert.equal(refund.payment.reference, 'CMD-1001');

  const sum = await api('GET', '/v1/merchants/me/monitoring/summary', { token: state.alice });
  const usd = sum.body.currencies.find((c) => c.currency === 'USD');
  assert.ok(usd.received.count >= 2);
  assert.equal(usd.received.net, usd.received.gross - usd.received.fees);
  assert.ok(usd.outflows.refunds.amount >= 1500);
  assert.ok(usd.outflows.payouts_wallet.amount >= 400);
  assert.ok(usd.daily.length >= 1);
  assert.equal(usd.balance, (await api('GET', '/v1/merchants/me', { token: state.alice })).body.balances.find((b) => b.currency === 'USD').balance);

  const csv = await fetch(`${base}/v1/merchants/me/payments?format=csv&q=MHM`, { headers: { Authorization: `Bearer ${state.alice}` } });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const text = await csv.text();
  assert.match(text, /N° de vente \/ commande/);
  assert.match(text, /514687-MHM-681749, 994807-IQT-953743/);
  assert.match(text, /;20,00;0,50;19,50;/);
});

test('place de marché : répartition des paiements, argent des vendeurs réservé, retrait des seuls revenus', async () => {
  const lines = [
    { ref: 'V-1', label: 'Chemise', seller: 'Boutique A', amount: 60000, platform_amount: 6000, seller_amount: 54000, fees: { commission: 4000, protection: 1000, fixed: 1000 } },
    { ref: 'V-2', label: 'Pantalon', amount: 40000, platform_amount: 4000, seller_amount: 36000 },
  ];
  const tooBig = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 90000, currency: 'CDF', breakdown: lines } });
  assert.equal(tooBig.body.error.code, 'invalid_breakdown'); // lignes > montant du paiement
  const incoherent = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 102000, currency: 'CDF', breakdown: [{ ref: 'X', amount: 100, platform_amount: 60, seller_amount: 60 }] } });
  assert.equal(incoherent.body.error.code, 'invalid_breakdown');

  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 102000, currency: 'CDF', order_refs: ['V-1', 'V-2'], breakdown: lines } });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  assert.equal(pay.body.breakdown.length, 2);
  await api('POST', `/v1/checkout/${pay.body.id}/pay`, { body: { method: 'mobile_money', phone: '0841234567' } });
  const done = await waitFor(async () => { const v = await api('GET', `/v1/payments/${pay.body.id}`, { token: state.sk }); return v.body.status === 'succeeded' && v.body; });
  assert.equal(done.split.seller_due, 90000);
  assert.equal(done.split.extra, 2000); // frais refacturés à l'acheteur
  assert.equal(done.split.fees.commission, 4000);
  assert.equal(done.split.platform_net, 102000 - done.fee - 90000);

  // Historique du marchand : n° de commande et articles de la vente, sans les montants des vendeurs
  const hist = await api('GET', '/v1/transactions?limit=100', { token: state.alice });
  const credit = hist.body.data.find((t) => t.payment_id === pay.body.id && t.type === 'payment');
  assert.deepEqual(credit.order, { order_refs: ['V-1', 'V-2'], items: [{ ref: 'V-1', label: 'Chemise' }, { ref: 'V-2', label: 'Pantalon' }] });
  const one = await api('GET', `/v1/transactions/${credit.id}`, { token: state.alice });
  assert.deepEqual(one.body.order, credit.order);

  const summary = async () => (await api('GET', '/v1/merchants/me/monitoring/summary', { token: state.alice })).body.currencies.find((c) => c.currency === 'CDF');
  let cdf = await summary();
  assert.equal(cdf.revenue.has_split, true);
  assert.equal(cdf.revenue.seller_due, 90000);
  assert.ok(cdf.revenue.period.platform_net >= done.split.platform_net);
  assert.ok(cdf.revenue.available <= cdf.balance - 90000);

  // Retrait des revenus : jamais au-delà, l'argent des vendeurs reste dans le solde
  const send = (body) => api('POST', '/v1/transfers', { token: state.alice, body: { to: '0971112222', currency: 'CDF', pin: '2580', ...body } });
  const over = await send({ amount: cdf.revenue.available + 1 });
  assert.equal(over.status, 402);
  assert.equal(over.body.error.code, 'seller_funds_reserved');
  const all = await send({ amount: cdf.revenue.available });
  assert.equal(all.status, 201, JSON.stringify(all.body));
  assert.equal(all.body.amount, cdf.revenue.available);
  cdf = await summary();
  assert.equal(cdf.revenue.available, 0);
  assert.ok(cdf.balance >= 90000);
  const apiPayout = await api('POST', '/v1/payouts', { token: state.sk, body: { amount: 1000, currency: 'CDF', phone: '0812345678' } });
  assert.equal(apiPayout.body.error.code, 'seller_funds_reserved'); // même règle par l'API

  // Vente V-1 libérée par la plateforme : sa part vendeur peut être reversée
  await api('POST', `/v1/payments/${pay.body.id}`, { token: state.sk, body: { breakdown: lines.map((l) => (l.ref === 'V-1' ? { ...l, released: true } : l)) } });
  cdf = await summary();
  assert.equal(cdf.revenue.seller_due, 36000);
  const sellerOver = await send({ amount: cdf.balance - 36000 + 1, purpose: 'seller_payout' });
  assert.equal(sellerOver.status, 402);
  const seller = await send({ amount: 54000, purpose: 'seller_payout', note: 'V-1 Boutique A' });
  assert.equal(seller.status, 201, JSON.stringify(seller.body));
  const outs = await api('GET', '/v1/merchants/me/outflows?currency=CDF', { token: state.alice });
  assert.deepEqual(outs.body.data.slice(0, 2).map((o) => o.purpose), ['seller_payout', 'platform_revenue']);
  const det = await api('GET', `/v1/merchants/me/payments/${pay.body.id}`, { token: state.alice });
  assert.equal(det.body.split.seller_released, 54000);
});

test('remboursements depuis l\'app : motif et PIN obligatoires, par article, partiel, puis le reste', async () => {
  const lines = [
    { ref: 'R-1', label: 'Casque', amount: 6000, platform_amount: 600, seller_amount: 5400 },
    { ref: 'R-2', label: 'Chargeur', amount: 4000, platform_amount: 400, seller_amount: 3600 },
  ];
  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 10000, currency: 'USD', order_refs: ['R-1', 'R-2'], breakdown: lines } });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  await api('POST', `/v1/checkout/${pay.body.id}/pay`, { body: { method: 'mobile_money', phone: '0841234567' } });
  await waitFor(async () => (await api('GET', `/v1/payments/${pay.body.id}`, { token: state.sk })).body.status === 'succeeded');
  const refund = (body) => api('POST', `/v1/merchants/me/payments/${pay.body.id}/refunds`, { token: state.alice, body });

  const noReason = await refund({ pin: '2580', reason: 'ok' });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.error.code, 'reason_required');
  assert.equal(noReason.body.error.details.field, 'reason');
  const badPin = await refund({ pin: '0000', reason: 'Article indisponible' });
  assert.equal(badPin.body.error.code, 'invalid_pin');
  assert.equal(badPin.body.error.details.field, 'pin');
  const unknown = await refund({ pin: '2580', reason: 'Article indisponible', ref: 'X-9' });
  assert.equal(unknown.body.error.details.field, 'ref');

  // Un article : son montant, sa ligne marquée remboursée, motif et n° gardés sur l'opération
  const one = await refund({ pin: '2580', reason: 'Casque indisponible', ref: 'R-1' });
  assert.equal(one.status, 201, JSON.stringify(one.body));
  assert.equal(one.body.refund.amount, 6000);
  assert.equal(one.body.refund.order_ref, 'R-1');
  assert.equal(one.body.refund.reason, 'Casque indisponible');
  assert.equal(one.body.payment.refunded_amount, 6000);
  assert.equal(one.body.payment.breakdown.find((l) => l.ref === 'R-1').refunded, true);
  const op = one.body.payment.operations.find((o) => o.type === 'refund');
  assert.equal(op.order_ref, 'R-1');
  assert.equal(op.reason, 'Casque indisponible');
  const again = await refund({ pin: '2580', reason: 'Casque indisponible', ref: 'R-1' });
  assert.equal(again.body.error.code, 'line_already_refunded');
  // Le site renvoie sa répartition sans le savoir : l'article reste remboursé
  const resent = await api('POST', `/v1/payments/${pay.body.id}`, { token: state.sk, body: { breakdown: lines } });
  assert.equal(resent.body.breakdown.find((l) => l.ref === 'R-1').refunded, true);

  // Partiel, puis trop, puis tout le reste
  const part = await refund({ pin: '2580', reason: 'Geste commercial', amount: 1000 });
  assert.equal(part.status, 201, JSON.stringify(part.body));
  const tooMuch = await refund({ pin: '2580', reason: 'Geste commercial', amount: 3001 });
  assert.equal(tooMuch.body.error.code, 'amount_too_large');
  assert.equal(tooMuch.body.error.details.field, 'amount');
  const rest = await refund({ pin: '2580', reason: 'Commande annulée' });
  assert.equal(rest.status, 201, JSON.stringify(rest.body));
  assert.equal(rest.body.refund.amount, 3000);
  assert.equal(rest.body.payment.status, 'refunded');
  const over = await refund({ pin: '2580', reason: 'Commande annulée' });
  assert.equal(over.body.error.code, 'not_refundable');
});

test('place de marché : une conversion ne puise pas dans l\'argent des vendeurs', async () => {
  const c = await api('POST', '/v1/conversions', { token: state.alice, body: { from_currency: 'CDF', to_currency: 'USD', amount: 1000000, pin: '2580' } });
  assert.equal(c.status, 402, JSON.stringify(c.body));
  assert.equal(c.body.error.code, 'seller_funds_reserved', 'POST /v1/conversions (src/routes/wallet.js) doit appliquer assertWithdrawal sur le compte marchand');
});

test('checkout invité : paiement Orange Money direct', async () => {
  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 2500000, currency: 'CDF', description: 'Sac' } });
  const r = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { body: { method: 'mobile_money', phone: '0841234567' } });
  assert.equal(r.body.status, 'processing');
  const done = await waitFor(async () => { const v = await api('GET', `/v1/payments/${pay.body.id}`, { token: state.sk }); return v.body.status === 'succeeded' && v.body; });
  assert.equal(done.payer.operator, 'orange');
  assert.equal(done.method, 'mobile_money');
  // remboursement Mobile Money (décaissement)
  // remboursement total impossible : la commission n'est pas restituée, le solde net ne suffit pas
  const full = await api('POST', `/v1/payments/${pay.body.id}/refunds`, { token: state.sk, body: {} });
  assert.equal(full.status, 402);
  const ref = await api('POST', `/v1/payments/${pay.body.id}/refunds`, { token: state.sk, body: { amount: 2000000 } });
  assert.equal(ref.status, 201);
  await waitFor(async () => (await q.get('SELECT status FROM transactions WHERE id=?', ref.body.id)).status === 'succeeded');
});

test('checkout invité : carte refusée puis réessai réussi', async () => {
  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 1200, currency: 'USD' } });
  const dtok = await api('POST', '/sandbox/cards/tokenize', { body: { number: '4000000000000002', exp_month: 1, exp_year: 2031, cvc: '123' } });
  const fail = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { body: { method: 'card', token: dtok.body.token } });
  assert.equal(fail.status, 402);
  const tok = await api('POST', '/sandbox/cards/tokenize', { body: { number: '5555555555554444', exp_month: 1, exp_year: 2031, cvc: '123' } });
  const ok = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { body: { method: 'card', token: tok.body.token } });
  assert.equal(ok.body.status, 'succeeded');
  state.cardPay = pay.body.id;
});

test('remboursement carte : pas de dépassement en concurrence, restitution si le processeur refuse', async () => {
  const id = state.cardPay; // 1200 USD payés par carte
  const [r1, r2] = await Promise.all([
    api('POST', `/v1/payments/${id}/refunds`, { token: state.sk, body: { amount: 1000 } }),
    api('POST', `/v1/payments/${id}/refunds`, { token: state.sk, body: { amount: 1000 } }),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [201, 400]);
  assert.equal((await api('GET', `/v1/payments/${id}`, { token: state.sk })).body.refunded_amount, 1000);

  const usdBalance = async () => (await api('GET', '/v1/balance', { token: state.sk })).body.available.find((b) => b.currency === 'USD').amount;
  const balBefore = await usdBalance();
  const proc = cardProcessor();
  const original = proc.refund;
  proc.refund = async () => ({ status: 'failed', reason: 'Refus acquéreur (test)' });
  try {
    const fail = await api('POST', `/v1/payments/${id}/refunds`, { token: state.sk, body: { amount: 200 } });
    assert.equal(fail.status, 502);
  } finally {
    proc.refund = original;
  }
  const p = (await api('GET', `/v1/payments/${id}`, { token: state.sk })).body;
  assert.equal(p.refunded_amount, 1000);
  assert.equal(p.status, 'partially_refunded');
  assert.equal(await usdBalance(), balBefore);
});

test('SSRF : adresses internes reconnues', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:c0a8:10a', '::', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '2001::1', '::7f00:1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '41.243.1.1', '172.32.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808', '2a00:1450:4007::200e']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('sécurité : outil sandbox réservé à l\'équipe, jetons invalides, cartes de test, mots de passe courants', async () => {
  // L'outil qui change le niveau KYC (et active un compte) n'est plus accessible sans authentification de l'équipe.
  const open = await api('POST', '/sandbox/users/0811111111/kyc', { body: { level: 3 } });
  assert.equal(open.status, 401);
  const asUser = await api('POST', '/sandbox/users/0811111111/kyc', { token: state.bob, body: { level: 3 } });
  assert.equal(asUser.status, 401);

  // Jetons de session malformés ou falsifiés : refus propre (401), jamais d'erreur interne.
  for (const bad of ['a.b.c', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c3JfeCJ9.', `${state.bob.split('.').slice(0, 2).join('.')}.AAAA`, 'x'.repeat(5000)]) {
    assert.equal((await api('GET', '/v1/me', { token: bad })).status, 401, bad.slice(0, 20));
    assert.equal((await api('GET', '/v1/admin/me', { token: bad })).status, 401, bad.slice(0, 20));
  }

  // Réponses de l'API jamais mises en cache.
  const me = await fetch(`${base}/v1/me`, { headers: { Authorization: `Bearer ${state.bob}` } });
  assert.equal(me.headers.get('cache-control'), 'no-store');
  assert.match(me.headers.get('content-security-policy'), /object-src 'none'/);

  // Démonstration : seules les cartes de test sont acceptées ; un jeton fabriqué à la main est refusé.
  const real = await api('POST', '/sandbox/cards/tokenize', { body: { number: '4111 1111 1111 1111', exp_month: 12, exp_year: 2030, cvc: '123' } });
  assert.equal(real.body.error.code, 'test_card_required');
  const forged = `tok_test_${Buffer.from(JSON.stringify({ b: '<img src=x onerror=alert(1)>', l: '<b>1</b>', m: 12, y: 2030, o: 'ok' })).toString('base64url')}`;
  const add = await api('POST', '/v1/cards', { token: state.bob, body: { token: forged } });
  assert.equal(add.body.error.code, 'invalid_card_token');

  // Mots de passe trop courants refusés à l'inscription.
  const otp = await api('POST', '/v1/auth/otp', { body: { email: 'mdp.faible@test.cd', purpose: 'register' } });
  const weak = await api('POST', '/v1/auth/register', { body: { account_type: 'personal', email: 'mdp.faible@test.cd', otp_code: otp.body.sandbox_code, full_name: 'Mot Depasse', password: 'Password1', pin: '4826' } });
  assert.equal(weak.body.error.code, 'weak_password');

  // Résolution DNS contrôlée : une destination interne est refusée au moment de la connexion.
  const { guardedLookup } = await import('../src/netguard.js');
  const err = await new Promise((resolve) => guardedLookup('localhost', {}, (e) => resolve(e)));
  assert.equal(err?.code, 'EFORBIDDEN');
});

test('support : demande, réponse du conseiller, note interne invisible, droits', async () => {
  const { outbox } = await import('../src/providers/email/index.js');
  const u = await register({ activate: false, email: 'client.support@test.cd', full_name: 'Client Support', password: 'motdepasse5', pin: '6402' });
  assert.equal(u.status, 201);
  const tok = u.body.token;
  const other = await register({ email: 'curieux.support@test.cd', full_name: 'Curieux Support', password: 'motdepasse5', pin: '6402' });

  // Un compte non activé peut écrire au support (c'est souvent lui qui en a besoin).
  const bad = await api('POST', '/v1/support/tickets', { token: tok, body: { subject: '', message: 'x' } });
  assert.equal(bad.body.error.code, 'invalid_subject');
  const foreign = await api('POST', '/v1/support/tickets', { token: tok, body: { subject: 'Paiement', message: 'Bonjour', transaction_id: 'txn_inconnu' } });
  assert.equal(foreign.body.error.code, 'invalid_transaction');
  const created = await api('POST', '/v1/support/tickets', { token: tok, body: { category: 'payment', subject: '<b>Paiement bloqué</b>', message: 'Ma recharge de 10 $ n’est pas arrivée.' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const t = created.body.ticket;
  assert.ok(t.number >= 1001);
  assert.equal(t.status, 'open');
  assert.equal(created.body.messages.length, 1);
  assert.ok(outbox.some((m) => m.to === 'client.support@test.cd' && m.subject.includes(`#${t.number}`)));

  // Personne d'autre ne peut lire la demande ; un utilisateur n'a pas accès à la file du support.
  assert.equal((await api('GET', `/v1/support/tickets/${t.id}`, { token: other.body.token })).status, 404);
  assert.equal((await api('POST', `/v1/support/tickets/${t.id}/messages`, { token: other.body.token, body: { body: 'intrusion' } })).status, 404);
  assert.equal((await api('GET', '/v1/admin/support/tickets', { token: tok })).status, 401);

  // L'équipe voit la demande dans la file, ajoute une note interne puis répond.
  const sa = bo(ADMIN_KEY);
  const queue = await sa('GET', '/support/tickets?status=open');
  const inQueue = queue.body.data.find((x) => x.id === t.id);
  assert.equal(inQueue.unread, 1);
  assert.equal(inQueue.user.email, 'client.support@test.cd');
  assert.equal((await sa('POST', `/support/tickets/${t.id}/messages`, { body: 'Vérifier le relevé Airtel du jour.', internal: true })).status, 201);
  const replied = await sa('POST', `/support/tickets/${t.id}/messages`, { body: 'Bonjour, nous vérifions votre recharge.' });
  assert.equal(replied.body.ticket.status, 'answered');
  assert.equal(replied.body.ticket.assigned.name, 'conformite'); // répondre attribue la demande
  assert.ok(outbox.some((m) => m.to === 'client.support@test.cd' && m.subject.startsWith('Réponse du support')));

  // Côté utilisateur : réponse visible, note interne jamais transmise, non-lus remis à zéro à la lecture.
  assert.equal((await api('GET', '/v1/support/unread', { token: tok })).body.unread, 1);
  const seen = await api('GET', `/v1/support/tickets/${t.id}`, { token: tok });
  assert.deepEqual(seen.body.messages.map((m) => m.author), ['user', 'support']);
  assert.ok(!JSON.stringify(seen.body).includes('relevé Airtel'));
  assert.equal(seen.body.messages[1].author_name, 'conformite · Support Pay243'); // prénom du conseiller seulement
  assert.equal((await api('GET', '/v1/support/unread', { token: tok })).body.unread, 0);

  // L'utilisateur répond : la demande revient dans la file. Close par l'équipe : lecture seule pour l'utilisateur.
  const back = await api('POST', `/v1/support/tickets/${t.id}/messages`, { token: tok, body: { body: 'Merci, j’attends.' } });
  assert.equal(back.body.ticket.status, 'open');
  assert.equal((await sa('POST', `/support/tickets/${t.id}/status`, { status: 'closed' })).body.ticket.status, 'closed');
  const locked = await api('POST', `/v1/support/tickets/${t.id}/messages`, { token: tok, body: { body: 'Toujours rien.' } });
  assert.equal(locked.status, 409); assert.equal(locked.body.error.code, 'ticket_closed');
  const still = await api('GET', `/v1/support/tickets/${t.id}`, { token: tok }); // toujours lisible
  assert.equal(still.body.ticket.status, 'closed'); assert.ok(!still.body.messages.some((m) => m.body === 'Toujours rien.'));
  // Seule l'équipe peut la rouvrir ; l'utilisateur peut alors répondre, puis la marquer comme résolue.
  assert.equal((await sa('POST', `/support/tickets/${t.id}/status`, { status: 'open' })).body.ticket.status, 'open');
  assert.equal((await api('POST', `/v1/support/tickets/${t.id}/messages`, { token: tok, body: { body: 'Toujours rien.' } })).body.ticket.status, 'open');
  assert.equal((await api('POST', `/v1/support/tickets/${t.id}/close`, { token: tok })).body.ticket.status, 'closed');
  assert.equal((await api('POST', `/v1/support/tickets/${t.id}/messages`, { token: tok, body: { body: 'Encore ?' } })).status, 409);

  // Vue équipe : tout l'historique, notes internes comprises ; actions journalisées.
  const full = await sa('GET', `/support/tickets/${t.id}`);
  assert.ok(full.body.messages.some((m) => m.internal && m.body.includes('relevé Airtel')));
  const audit = await sa('GET', '/audit?action=support');
  assert.ok(audit.body.data.some((a) => a.action === 'support.reply' && a.target === t.id));

  // Limite : 5 nouvelles demandes par heure et par utilisateur.
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await api('POST', '/v1/support/tickets', { token: other.body.token, body: { subject: `Question ${i}`, message: 'Bonjour' } })).status);
  assert.deepEqual(codes.slice(0, 5), [201, 201, 201, 201, 201]);
  assert.ok([409, 429].includes(codes[5]));
});

test('support : pièces jointes chiffrées (photo, PDF), notes internes et droits', async () => {
  const u = await register({ email: 'pj.support@test.cd', full_name: 'Pièce Jointe', password: 'motdepasse5', pin: '6402' });
  const tok = u.body.token;
  const other = await register({ email: 'pj.curieux@test.cd', full_name: 'Autre Curieux', password: 'motdepasse5', pin: '6402' });
  const upload = async (token, buf, type, name, path = '/v1/support/files') => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': type, Authorization: `Bearer ${token}`, 'X-File-Name': encodeURIComponent(name) }, body: buf });
    return { status: r.status, body: await r.json() };
  };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2000, 7)]);
  const pdf = Buffer.from('%PDF-1.4\n% reçu de paiement\n%%EOF\n');

  // Le type réel est vérifié ; le nom est nettoyé et l'extension imposée.
  assert.equal((await upload(tok, Buffer.from('<script>alert(1)</script>'), 'image/png', 'x.png')).status, 415);
  const img = await upload(tok, png, 'image/png', '../../capture écran.exe');
  assert.equal(img.status, 201);
  assert.equal(img.body.name, 'capture écran.png');
  const doc = await upload(tok, pdf, 'application/pdf', 'reçu.pdf');
  assert.equal(doc.body.mime, 'application/pdf');
  // Chiffré au repos.
  const row = await q.get('SELECT storage_key FROM support_files WHERE id=?', img.body.id);
  const onDisk = fs.readFileSync(pathMod.join(process.env.KYC_STORAGE_DIR, 'support', `${row.storage_key}.enc`));
  assert.ok(!onDisk.includes(png.subarray(0, 8)));

  // Le fichier d'un autre utilisateur ne peut pas être joint.
  const stolen = await api('POST', '/v1/support/tickets', { token: other.body.token, body: { subject: 'Vol', message: 'test', attachments: [img.body.id] } });
  assert.equal(stolen.status, 400);
  const created = await api('POST', '/v1/support/tickets', { token: tok, body: { subject: 'Recharge', message: 'Voici la capture et le reçu.', attachments: [img.body.id, doc.body.id] } });
  assert.equal(created.status, 201);
  const t = created.body.ticket;
  assert.deepEqual(created.body.messages[0].attachments.map((a) => a.name), ['capture écran.png', 'reçu.pdf']);
  // Un fichier déjà envoyé ne peut pas être réutilisé ; 3 pièces max.
  assert.equal((await api('POST', `/v1/support/tickets/${t.id}/messages`, { token: tok, body: { body: 'encore', attachments: [img.body.id] } })).status, 400);
  assert.equal((await api('POST', `/v1/support/tickets/${t.id}/messages`, { token: tok, body: { attachments: ['a', 'b', 'c', 'd'] } })).status, 400);

  // Téléchargement : image affichée, PDF téléchargé, page isolée.
  const f1 = await fetch(`${base}/v1/support/tickets/${t.id}/files/${img.body.id}`, { headers: { Authorization: `Bearer ${tok}` } });
  assert.equal(f1.status, 200);
  assert.equal(f1.headers.get('content-type'), 'image/png');
  assert.match(f1.headers.get('content-security-policy'), /sandbox/);
  assert.ok(Buffer.from(await f1.arrayBuffer()).equals(png));
  const f2 = await fetch(`${base}/v1/support/tickets/${t.id}/files/${doc.body.id}`, { headers: { Authorization: `Bearer ${tok}` } });
  assert.match(f2.headers.get('content-disposition'), /^attachment;/);
  assert.equal((await fetch(`${base}/v1/support/tickets/${t.id}/files/${img.body.id}`, { headers: { Authorization: `Bearer ${other.body.token}` } })).status, 404);

  // L'équipe lit les fichiers, joint un document à une note interne (invisible du client) puis à une réponse sans texte.
  const sa = bo(ADMIN_KEY);
  assert.equal((await fetch(`${base}/v1/admin/support/tickets/${t.id}/files/${doc.body.id}`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` } })).status, 200);
  const note = await upload(ADMIN_KEY, pdf, 'application/pdf', 'releve-operateur.pdf', '/v1/admin/support/files');
  assert.equal(note.status, 201);
  assert.equal((await sa('POST', `/support/tickets/${t.id}/messages`, { body: 'Relevé opérateur', internal: true, attachments: [note.body.id] })).status, 201);
  const ans = await upload(ADMIN_KEY, png, 'image/png', 'procedure.png', '/v1/admin/support/files');
  assert.equal((await sa('POST', `/support/tickets/${t.id}/messages`, { attachments: [ans.body.id] })).status, 201);
  const seen = await api('GET', `/v1/support/tickets/${t.id}`, { token: tok });
  const files = seen.body.messages.flatMap((m) => m.attachments.map((a) => a.id));
  assert.ok(files.includes(ans.body.id));
  assert.ok(!files.includes(note.body.id));
  assert.equal((await fetch(`${base}/v1/support/tickets/${t.id}/files/${note.body.id}`, { headers: { Authorization: `Bearer ${tok}` } })).status, 404);
  assert.equal((await fetch(`${base}/v1/support/tickets/${t.id}/files/${ans.body.id}`, { headers: { Authorization: `Bearer ${tok}` } })).status, 200);
  // Sans pièce jointe, le texte reste obligatoire.
  assert.equal((await api('POST', `/v1/support/tickets/${t.id}/messages`, { token: tok, body: { body: '  ' } })).status, 400);
});

test('retrait Mobile Money échoué -> fonds et frais restitués', async () => {
  const before = (await api('GET', '/v1/wallets', { token: state.bob })).body.data.find((x) => x.currency === 'USD').balance;
  const w = await api('POST', '/v1/withdrawals', { token: state.bob, body: { amount: 1000, currency: 'USD', pin: '9137', phone: '0990000000' } });
  assert.equal(w.status, 202);
  const mid = (await api('GET', '/v1/wallets', { token: state.bob })).body.data.find((x) => x.currency === 'USD').balance;
  assert.equal(mid, before - 1010);
  await waitFor(async () => (await api('GET', `/v1/transactions/${w.body.id}`, { token: state.bob })).body.status === 'failed');
  const afterBal = (await api('GET', '/v1/wallets', { token: state.bob })).body.data.find((x) => x.currency === 'USD').balance;
  assert.equal(afterBal, before);
});

test('versement marchand + solde', async () => {
  const bal = await api('GET', '/v1/balance', { token: state.sk });
  const usd = bal.body.available.find((b) => b.currency === 'USD').amount;
  assert.ok(usd > 0);
  const p = await api('POST', '/v1/payouts', { token: state.sk, body: { amount: 1000, currency: 'USD', phone: '0812345678' } });
  assert.equal(p.status, 202);
});

test('compte entreprise : un seul compte, le compte marchand (reçoit, envoie, historique)', async () => {
  const r = await register({ account_type: 'business', business_name: 'Kin Compte Unique', full_name: 'Ruth Tshala', password: 'motdepasse9', pin: '5173' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const token = r.body.token;
  state.ruth = token;
  const m = (await api('GET', '/v1/merchants/me', { token })).body;
  const merchantUsd = await q.get("SELECT id FROM wallets WHERE owner_type='merchant' AND owner_id=? AND currency='USD'", m.id);
  const usd = async () => (await api('GET', '/v1/wallets', { token })).body.data.find((w) => w.currency === 'USD');

  // Le compte d'une entreprise est son compte marchand (règle centrale, src/accounts.js)
  const { accountWallet } = await import('../src/accounts.js');
  const owner = await q.get('SELECT * FROM users WHERE id=?', r.body.user.id);
  assert.equal((await accountWallet(owner, 'USD')).id, merchantUsd.id);
  // Le wallet affiché est le compte marchand, pas un compte personnel à côté
  assert.equal((await usd()).id, merchantUsd.id, 'GET /v1/wallets (src/routes/wallet.js) doit renvoyer accountWallet(req.user), le compte marchand, et non le wallet personnel');

  // Un envoi reçu arrive sur le compte de l'entreprise
  const inT = await api('POST', '/v1/transfers', { token: state.bob, body: { to: r.body.user.email, amount: 300, currency: 'USD', pin: '9137' } });
  assert.equal(inT.status, 201, JSON.stringify(inT.body));
  assert.equal((await usd()).balance, 300);
  assert.equal((await api('GET', '/v1/merchants/me', { token })).body.balances.find((b) => b.currency === 'USD').balance, 300);

  // Un envoi fait depuis le compte de l'entreprise part de ce même compte
  const outT = await api('POST', '/v1/transfers', { token, body: { to: 'patrick.ilunga@test.cd', amount: 100, currency: 'USD', pin: '5173' } });
  assert.equal(outT.status, 201, JSON.stringify(outT.body));
  assert.equal((await usd()).balance, 200);
  const personal = await q.get("SELECT balance FROM wallets WHERE owner_type='user' AND owner_id=? AND currency='USD'", r.body.user.id);
  assert.equal(personal?.balance || 0, 0);

  // L'historique du wallet montre les deux opérations, vues du compte de l'entreprise
  const hist = (await api('GET', '/v1/transactions', { token })).body.data;
  assert.equal(hist.find((x) => x.id === inT.body.id)?.direction, 'credit');
  assert.equal(hist.find((x) => x.id === outT.body.id)?.direction, 'debit');
});

test('compte entreprise : un envoi du titulaire compte dans son plafond journalier', async () => {
  const t = await api('POST', '/v1/transfers', { token: state.ruth, body: { to: '0971112222', amount: 10, currency: 'USD', pin: '5173' } });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const ruthId = (await api('GET', '/v1/me', { token: state.ruth })).body.user.id;
  const row = await q.get('SELECT metadata FROM transactions WHERE id=?', t.body.id);
  assert.equal(JSON.parse(row.metadata).initiated_by, ruthId, 'POST /v1/transfers (src/routes/wallet.js) doit marquer initiated_by sur un envoi depuis le compte marchand');
});

test('compte entreprise : un retrait Mobile Money part du compte marchand', async () => {
  const balance = async () => (await api('GET', '/v1/merchants/me', { token: state.ruth })).body.balances.find((b) => b.currency === 'USD').balance;
  const b0 = await balance();
  const w = await api('POST', '/v1/withdrawals', { token: state.ruth, body: { amount: 100, currency: 'USD', phone: '0812345678', pin: '5173' } });
  assert.equal(w.status, 202, JSON.stringify(w.body));
  assert.equal(w.body.type, 'payout');
  assert.equal(await balance(), b0 - 100 - w.body.fee);
  const ruthId = (await api('GET', '/v1/me', { token: state.ruth })).body.user.id;
  const row = await q.get('SELECT metadata FROM transactions WHERE id=?', w.body.id);
  assert.equal(JSON.parse(row.metadata || '{}').initiated_by, ruthId, 'POST /v1/withdrawals (src/routes/wallet.js) doit marquer initiated_by sur un retrait depuis le compte marchand');
});

test('compte entreprise : l\'espace marchand indique le taux des frais de retrait', async () => {
  const m = (await api('GET', '/v1/merchants/me', { token: state.ruth })).body;
  assert.equal(typeof m.fees.withdrawal_percent, 'number', 'GET /v1/merchants/me (src/routes/merchants.js) doit exposer fees.withdrawal_percent');
});

test('compte entreprise : une recharge Mobile Money arrive sur le compte marchand', async () => {
  const balance = async () => (await api('GET', '/v1/merchants/me', { token: state.ruth })).body.balances.find((b) => b.currency === 'USD').balance;
  const b0 = await balance();
  const t = await api('POST', '/v1/topups', { token: state.ruth, body: { amount: 500, currency: 'USD', phone: '0812345678' } });
  assert.equal(t.status, 202, JSON.stringify(t.body));
  await waitFor(async () => (await q.get('SELECT status FROM transactions WHERE id=?', t.body.id)).status === 'succeeded');
  assert.equal(await balance(), b0 + 500, 'POST /v1/topups (src/routes/wallet.js) doit créditer accountWallet(req.user), le compte marchand');
});

test('compte entreprise : une conversion se fait entre les soldes du compte marchand', async () => {
  const balances = async () => Object.fromEntries((await api('GET', '/v1/merchants/me', { token: state.ruth })).body.balances.map((b) => [b.currency, b.balance]));
  const b0 = await balances();
  const c = await api('POST', '/v1/conversions', { token: state.ruth, body: { from_currency: 'USD', to_currency: 'CDF', amount: 100, pin: '5173' } });
  assert.equal(c.status, 201, `POST /v1/conversions (src/routes/wallet.js) doit convertir depuis accountWallet(req.user), le compte marchand, et non le wallet personnel vide : ${JSON.stringify(c.body)}`);
  const b1 = await balances();
  assert.equal(b1.USD, b0.USD - 100, 'POST /v1/conversions (src/routes/wallet.js) doit débiter accountWallet(req.user, from)');
  assert.equal(b1.CDF, b0.CDF + JSON.parse((await q.get('SELECT metadata FROM transactions WHERE id=?', c.body.id)).metadata).to_amount);
});

test('compte entreprise : un paiement au checkout part du compte marchand', async () => {
  const balance = async () => (await api('GET', '/v1/merchants/me', { token: state.ruth })).body.balances.find((b) => b.currency === 'USD').balance;
  const b0 = await balance();
  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 200, currency: 'USD', description: 'Fournitures' } });
  const view = await api('GET', `/v1/checkout/${pay.body.id}`, { token: state.ruth });
  assert.equal(view.body.customer.balance, b0, 'GET /v1/checkout/:id (src/routes/checkout.js) doit afficher le solde de accountWallet(req.user)');
  const r = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { token: state.ruth, body: { method: 'wallet', pin: '5173' } });
  assert.equal(r.body.status, 'succeeded', `payWithWallet (src/services/payments.js) doit payer depuis accountWallet(user) : ${JSON.stringify(r.body)}`);
  assert.equal(await balance(), b0 - 202, 'le prix + 1,2 % de protection des achats payés par l\'acheteur');
  state.ruthPayment = pay.body.id;
});

test('compte entreprise : un remboursement revient sur le compte marchand', async () => {
  const balance = async () => (await api('GET', '/v1/merchants/me', { token: state.ruth })).body.balances.find((b) => b.currency === 'USD').balance;
  const b0 = await balance();
  const ref = await api('POST', `/v1/payments/${state.ruthPayment}/refunds`, { token: state.sk, body: { amount: 50 } });
  assert.equal(ref.status, 201, JSON.stringify(ref.body));
  assert.equal(await balance(), b0 + 50, 'refundPayment (src/services/payments.js) doit rembourser sur accountWallet(client), le compte marchand');
});

test('compte entreprise : relevés et export couvrent les opérations du compte marchand', async () => {
  const months = (await api('GET', '/v1/me/statements', { token: state.ruth })).body.data;
  assert.ok(months.length >= 1 && months[0].count >= 5, `GET /v1/me/statements (src/routes/settings.js) doit lire accountWalletIds(req.user) : ${JSON.stringify(months)}`);
  const exp = await api('GET', '/v1/me/export', { token: state.ruth });
  assert.ok(exp.body.transactions.length >= 5);

  // Montant net (userTransactions, src/routes/settings.js) : ce qui entre ou sort réellement du compte.
  const out = exp.body.transactions.find((t) => t.direction === 'debit' && t.method === 'mobile_money' && t.fee > 0);
  assert.equal(out.net, -(out.amount + out.fee), 'retrait : montant + frais');
  const conv = exp.body.transactions.find((t) => t.type === 'conversion');
  assert.ok(conv.net < 0 && conv.net >= -(conv.amount + conv.fee), 'conversion : net dans la devise débitée seulement');
  const paid = (await api('GET', '/v1/me/export', { token: state.alice })).body.transactions
    .find((t) => t.type === 'payment' && t.direction === 'credit' && t.payment_id === state.ruthPayment);
  assert.equal(paid.net, paid.amount - (paid.metadata.protection_fee || 0) - paid.fee, 'paiement reçu : prix moins commission');
  const month = paid.created_at.slice(0, 7);
  const csv = await (await fetch(`${base}/v1/me/statements/${month}`, { headers: { Authorization: `Bearer ${state.alice}` } })).text();
  assert.match(csv.split('\r\n')[0], /;Frais;Net$/);
  const line = csv.split('\r\n').find((l) => l.includes(paid.id));
  assert.ok(line.endsWith(';' + (paid.net / 100).toFixed(2).replace('.', ',')), `relevé : colonne Net du paiement reçu (${line})`);
});

// ---------------- Comptes bancaires (paramètres) ----------------
test('comptes bancaires : ajout avec le PIN, liste avec le numéro masqué', async () => {
  const add = await api('POST', '/v1/me/bank-accounts', { token: state.bob, body: { bank_name: 'Rawbank', holder_name: 'Patrick Ilunga', account_number: '0501 0000 1234 5678', currency: 'USD', pin: '9137' } });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.object, 'bank_account');
  assert.equal(add.body.account_number, '•••• 5678');
  const list = (await api('GET', '/v1/me/bank-accounts', { token: state.bob })).body.data;
  assert.deepEqual(list.map((b) => [b.bank_name, b.holder_name, b.currency, b.account_number]), [['Rawbank', 'Patrick Ilunga', 'USD', '•••• 5678']]);
});

test('comptes bancaires : champs vérifiés (banque, numéro, devise, SWIFT)', async () => {
  const base = { bank_name: 'Equity BCDC', holder_name: 'Patrick Ilunga', account_number: '00011-22233344455', currency: 'CDF', pin: '9137' };
  const code = async (body) => (await api('POST', '/v1/me/bank-accounts', { token: state.bob, body: { ...base, ...body } })).body.error?.code;
  assert.equal(await code({ bank_name: ' ' }), 'invalid_bank_name');
  assert.equal(await code({ account_number: '12AB' }), 'invalid_account_number');
  assert.equal(await code({ account_number: '12345678901234567890123456789012345' }), 'invalid_account_number');
  assert.equal(await code({ currency: 'EUR' }), 'invalid_currency');
  assert.equal(await code({ swift: 'RAW' }), 'invalid_swift');
  const ok = await api('POST', '/v1/me/bank-accounts', { token: state.bob, body: { ...base, swift: 'bcdccdki' } });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.swift, 'BCDCCDKI');
  assert.equal((await api('POST', '/v1/me/bank-accounts', { token: state.bob, body: base })).body.error?.code, 'bank_account_exists');
});

test('comptes bancaires : le titulaire est l\'utilisateur, ou l\'entreprise pour un compte entreprise', async () => {
  const add = (token, holder_name, pin, account_number) => api('POST', '/v1/me/bank-accounts', { token, body: { bank_name: 'TMB', holder_name, account_number, currency: 'USD', pin } });
  const other = await add(state.bob, 'Jean Mukoko', '9137', '11112222333');
  assert.equal(other.body.error?.code, 'holder_mismatch', 'POST /v1/me/bank-accounts (src/routes/settings.js) doit refuser un titulaire qui n\'est pas l\'utilisateur');
  assert.equal((await add(state.bob, 'ILUNGA KABEYA Patrick', '9137', '11112222444')).status, 201); // ordre, casse, post-nom
  assert.equal((await add(state.ruth, 'Kin Compte Unique', '5173', '55556666777')).status, 201); // raison sociale
  assert.equal((await add(state.ruth, 'Ruth Tshala', '5173', '55556666888')).body.error?.code, 'holder_mismatch');
});

test('comptes bancaires : PIN requis, suppression par le seul titulaire', async () => {
  const bad = await api('POST', '/v1/me/bank-accounts', { token: state.bob, body: { bank_name: 'Ecobank', holder_name: 'Patrick Ilunga', account_number: '99990000111', currency: 'USD', pin: '0000' } });
  assert.equal(bad.status, 401);
  const [first] = (await api('GET', '/v1/me/bank-accounts', { token: state.bob })).body.data;
  assert.equal((await api('DELETE', `/v1/me/bank-accounts/${first.id}`, { token: state.ruth })).status, 404, 'DELETE /v1/me/bank-accounts/:id (src/routes/settings.js) : seul le titulaire supprime son compte');
  const del = await api('DELETE', `/v1/me/bank-accounts/${first.id}`, { token: state.bob });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.ok(!(await api('GET', '/v1/me/bank-accounts', { token: state.bob })).body.data.some((b) => b.id === first.id));
});

test('comptes bancaires : alerte de sécurité à chaque ajout, 5 comptes au plus', async () => {
  const { outbox } = await import('../src/providers/email/index.js');
  const ruth = (await api('GET', '/v1/me', { token: state.ruth })).body.user;
  const before = outbox.filter((m) => m.to === ruth.email && /compte bancaire/i.test(m.subject)).length;
  const add = (n) => api('POST', '/v1/me/bank-accounts', { token: state.ruth, body: { bank_name: 'Access Bank', holder_name: 'Kin Compte Unique', account_number: `7000000000${n}`, currency: 'CDF', pin: '5173' } });
  for (const n of [1, 2, 3, 4]) assert.equal((await add(n)).status, 201);
  assert.equal(outbox.filter((m) => m.to === ruth.email && /compte bancaire/i.test(m.subject)).length, before + 4, 'POST /v1/me/bank-accounts (src/routes/settings.js) doit envoyer une alerte de sécurité');
  assert.equal((await add(5)).body.error?.code, 'too_many_bank_accounts');
});

test('comptes bancaires : inclus dans l\'export des données personnelles', async () => {
  const exp = await api('GET', '/v1/me/export', { token: state.ruth });
  assert.equal(exp.body.bank_accounts?.length, 5, 'GET /v1/me/export (src/routes/settings.js) doit inclure les comptes bancaires');
});

// ---------------- Retrait vers un compte bancaire (virement fait par l'équipe Finance) ----------------
test('retrait bancaire : les fonds sont réservés, l\'opération attend le virement', async () => {
  const bank = (await api('GET', '/v1/me/bank-accounts', { token: state.bob })).body.data.find((b) => b.currency === 'USD');
  const usd = async () => (await api('GET', '/v1/wallets', { token: state.bob })).body.data.find((w) => w.currency === 'USD').balance;
  const b0 = await usd();
  const w = await api('POST', '/v1/withdrawals', { token: state.bob, body: { method: 'bank', bank_account_id: bank.id, amount: 100, pin: '9137' } });
  assert.equal(w.status, 202, `POST /v1/withdrawals method=bank (src/routes/wallet.js) : ${JSON.stringify(w.body)}`);
  assert.equal(w.body.status, 'pending');
  assert.equal(w.body.method, 'bank');
  assert.equal(w.body.currency, 'USD'); // devise du compte bancaire
  assert.equal(await usd(), b0 - 100 - w.body.fee);
  state.bankWithdrawal = w.body.id;
});

test('retrait bancaire : la Finance voit les coordonnées complètes du compte', async () => {
  const list = await api('GET', '/v1/admin/bank-withdrawals?status=pending', { token: ADMIN_KEY });
  assert.equal(list.status, 200, `GET /v1/admin/bank-withdrawals (src/routes/admin.js) : ${JSON.stringify(list.body)}`);
  const row = list.body.data.find((x) => x.id === state.bankWithdrawal);
  assert.equal(row.bank.account_number, '11112222444'); // numéro complet pour faire le virement
  assert.equal(row.bank.holder_name, 'ILUNGA KABEYA Patrick');
  assert.equal(row.user.full_name, 'Patrick Ilunga');
});

test('retrait bancaire : la Finance marque le virement payé, une seule fois', async () => {
  const paid = await api('POST', `/v1/admin/bank-withdrawals/${state.bankWithdrawal}/paid`, { token: ADMIN_KEY, body: { reference: 'VIR-TMB-000123' } });
  assert.equal(paid.status, 200, `POST /v1/admin/bank-withdrawals/:id/paid (src/routes/admin.js) manquant : ${JSON.stringify(paid.body)}`);
  const t = await api('GET', `/v1/transactions/${state.bankWithdrawal}`, { token: state.bob });
  assert.equal(t.body.status, 'succeeded');
  assert.equal((await api('POST', `/v1/admin/bank-withdrawals/${state.bankWithdrawal}/paid`, { token: ADMIN_KEY, body: { reference: 'VIR-TMB-000999' } })).status, 409); // une seule fois
});

test('retrait bancaire : l\'utilisateur est prévenu du virement, avec sa référence', async () => {
  const { outbox } = await import('../src/providers/email/index.js');
  const bob = (await api('GET', '/v1/me', { token: state.bob })).body.user;
  assert.ok(bob.email, 'Patrick doit avoir un email');
  assert.ok(outbox.some((m) => m.to === bob.email && /Virement/.test(m.subject) && (m.text || '').includes('VIR-TMB-000123')),
    'POST /v1/admin/bank-withdrawals/:id/paid (src/routes/admin.js) doit prévenir l\'utilisateur (notifyUser)');
});

test('retrait bancaire : un virement rejeté rend tout l\'argent, frais compris, avec le motif', async () => {
  const bank = (await api('GET', '/v1/me/bank-accounts', { token: state.bob })).body.data.find((b) => b.currency === 'USD');
  const usd = async () => (await api('GET', '/v1/wallets', { token: state.bob })).body.data.find((w) => w.currency === 'USD').balance;
  const b0 = await usd();
  const w = await api('POST', '/v1/withdrawals', { token: state.bob, body: { method: 'bank', bank_account_id: bank.id, amount: 50, pin: '9137' } });
  assert.equal(w.status, 202, JSON.stringify(w.body));
  assert.equal((await api('POST', `/v1/admin/bank-withdrawals/${w.body.id}/reject`, { token: ADMIN_KEY, body: {} })).body.error?.code, 'reason_required',
    'POST /v1/admin/bank-withdrawals/:id/reject (src/routes/admin.js) : motif obligatoire');
  const rej = await api('POST', `/v1/admin/bank-withdrawals/${w.body.id}/reject`, { token: ADMIN_KEY, body: { reason: 'Numéro de compte refusé par la banque' } });
  assert.equal(rej.status, 200, `POST /v1/admin/bank-withdrawals/:id/reject : src/routes/admin.js doit importer rejectBankWithdrawal depuis src/services/bankWithdrawals.js (ReferenceError côté serveur) : ${JSON.stringify(rej.body)}`);
  assert.equal(await usd(), b0);
  const t = (await api('GET', `/v1/transactions/${w.body.id}`, { token: state.bob })).body;
  assert.equal(t.status, 'failed');
});

test('retrait bancaire : le compte ne se supprime pas tant qu\'un virement vers lui est en attente', async () => {
  const bank = (await api('GET', '/v1/me/bank-accounts', { token: state.bob })).body.data.find((b) => b.currency === 'USD');
  const w = await api('POST', '/v1/withdrawals', { token: state.bob, body: { method: 'bank', bank_account_id: bank.id, amount: 30, pin: '9137' } });
  assert.equal(w.status, 202, JSON.stringify(w.body));
  const del = await api('DELETE', `/v1/me/bank-accounts/${bank.id}`, { token: state.bob });
  assert.equal(del.body.error?.code, 'withdrawal_pending', 'DELETE /v1/me/bank-accounts/:id (src/routes/settings.js) : refusé si un retrait bancaire vers ce compte est en attente');
  await api('POST', `/v1/admin/bank-withdrawals/${w.body.id}/paid`, { token: ADMIN_KEY, body: { reference: 'VIR-TMB-000124' } });
});

test('retrait bancaire : une entreprise retire depuis son compte marchand', async () => {
  const bank = (await api('GET', '/v1/me/bank-accounts', { token: state.ruth })).body.data.find((b) => b.currency === 'CDF');
  const cdf = async () => (await api('GET', '/v1/merchants/me', { token: state.ruth })).body.balances.find((b) => b.currency === 'CDF').balance;
  const b0 = await cdf();
  const w = await api('POST', '/v1/withdrawals', { token: state.ruth, body: { method: 'bank', bank_account_id: bank.id, amount: 1000, pin: '5173' } });
  assert.equal(w.status, 202, JSON.stringify(w.body));
  assert.equal(w.body.type, 'payout');
  assert.equal(await cdf(), b0 - 1000 - w.body.fee);
  const other = await api('POST', '/v1/withdrawals', { token: state.ruth, body: { method: 'bank', bank_account_id: (await api('GET', '/v1/me/bank-accounts', { token: state.bob })).body.data[0].id, amount: 1000, pin: '5173' } });
  assert.equal(other.body.error?.code, 'bank_account_not_found'); // jamais le compte d'un autre
});

test('PIN bloqué après 5 erreurs', async () => {
  for (let i = 0; i < 5; i++) await api('POST', '/v1/transfers', { token: state.alice, body: { to_phone: '0971112222', amount: 100, currency: 'USD', pin: '1111' } });
  const r = await api('POST', '/v1/transfers', { token: state.alice, body: { to_phone: '0971112222', amount: 100, currency: 'USD', pin: '2580' } });
  assert.equal(r.status, 423);
});

// ---------------- KYC niveau 2 ----------------
/** Faux JPEG (signature FF D8 FF + octets aléatoires) : le serveur vérifie la signature, pas le contenu. */
const fakeJpeg = (size = 20_000) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(size)]);
async function upload(token, kind, buf, type = 'image/jpeg') {
  const r = await fetch(`${base}/v1/kyc/files/${kind}`, { method: 'POST', headers: { 'Content-Type': type, Authorization: `Bearer ${token}` }, body: buf });
  return { status: r.status, body: await r.json() };
}
async function uploadSet(token, kinds = ['id_front', 'id_back', 'selfie']) {
  const files = {};
  for (const k of kinds) {
    const r = await upload(token, k, fakeJpeg());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    files[k] = r.body.id;
  }
  return files;
}
const admin = (method, path, body) => api(method, `/v1/admin${path}`, { token: ADMIN_KEY, body });

test('KYC : envoi des pièces, chiffrement, refus puis validation au back-office', async () => {
  const st = await api('GET', '/v1/kyc', { token: state.bob });
  assert.equal(st.body.kyc_level, 1);
  assert.equal(st.body.can_submit, true);

  assert.equal((await upload(state.bob, 'id_front', Buffer.from('pas une image'.repeat(2000)), 'image/png')).status, 415);
  assert.equal((await upload(state.bob, 'id_front', fakeJpeg(100))).body.error.code, 'image_too_small');
  assert.equal((await upload(state.bob, 'passeport', fakeJpeg())).status, 400);
  assert.equal((await upload(state.bob, 'id_front', fakeJpeg(6 * 1024 * 1024))).status, 413);

  // Fichier chiffré au repos : le contenu en clair n'apparaît pas sur le disque
  const clear = fakeJpeg();
  const up = await upload(state.bob, 'id_front', clear);
  const row = await q.get('SELECT storage_key FROM kyc_files WHERE id=?', up.body.id);
  const onDisk = fs.readFileSync(pathMod.join(process.env.KYC_STORAGE_DIR, `${row.storage_key}.enc`));
  assert.equal(onDisk.includes(clear.subarray(100, 132)), false);

  const files = await uploadSet(state.bob);
  const base1 = { document_type: 'voter_card', document_number: 'cd-1234 5678', date_of_birth: '1990-04-12' };
  const noBack = await api('POST', '/v1/kyc/submissions', { token: state.bob, body: { ...base1, files: { id_front: files.id_front, selfie: files.selfie } } });
  assert.equal(noBack.body.error.code, 'missing_file');
  const minor = await api('POST', '/v1/kyc/submissions', { token: state.bob, body: { ...base1, date_of_birth: `${new Date().getFullYear() - 15}-01-01`, files } });
  assert.equal(minor.body.error.code, 'underage');
  const stolen = await api('POST', '/v1/kyc/submissions', { token: state.alice, body: { ...base1, files } });
  assert.equal(stolen.body.error.code, 'invalid_file'); // fichiers d'un autre utilisateur

  const sub = await api('POST', '/v1/kyc/submissions', { token: state.bob, body: { ...base1, files } });
  assert.equal(sub.status, 201);
  assert.equal(sub.body.status, 'pending');
  assert.equal(sub.body.document_number, '•••678'); // masqué côté utilisateur
  const twice = await api('POST', '/v1/kyc/submissions', { token: state.bob, body: { ...base1, files: await uploadSet(state.bob) } });
  assert.equal(twice.status, 409);

  // Back-office : accès protégé
  assert.equal((await api('GET', '/v1/admin/kyc/submissions')).status, 401);
  assert.equal((await api('GET', '/v1/admin/kyc/submissions', { token: state.bob })).status, 401);
  const list = await admin('GET', '/kyc/submissions');
  const item = list.body.data.find((x) => x.id === sub.body.id);
  assert.equal(item.document_number, 'CD12345678');
  const img = await fetch(`${base}/v1/admin/kyc/submissions/${sub.body.id}/files/id_front`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` } });
  assert.equal(img.headers.get('content-type'), 'image/jpeg');
  assert.equal(img.headers.get('cache-control'), 'no-store');
  const got = Buffer.from(await img.arrayBuffer());
  assert.equal(crypto.createHash('sha256').update(got).digest('hex'), (await q.get('SELECT sha256 FROM kyc_files WHERE id=?', files.id_front)).sha256);

  assert.equal((await admin('POST', `/kyc/submissions/${sub.body.id}/reject`, {})).body.error.code, 'reason_required');
  const rej = await admin('POST', `/kyc/submissions/${sub.body.id}/reject`, { reason: 'Photo floue ou illisible' });
  assert.equal(rej.body.status, 'rejected');
  assert.equal(rej.body.reviewer, 'conformite (clé)'); // clé de service : distinguée des comptes nominatifs
  const st2 = await api('GET', '/v1/kyc', { token: state.bob });
  assert.equal(st2.body.last_submission.review_note, 'Photo floue ou illisible');
  assert.equal(st2.body.can_submit, true);

  const reused = await api('POST', '/v1/kyc/submissions', { token: state.bob, body: { ...base1, files } });
  assert.equal(reused.body.error.code, 'file_already_used');
  const sub2 = await api('POST', '/v1/kyc/submissions', { token: state.bob, body: { ...base1, files: await uploadSet(state.bob) } });
  assert.equal(sub2.status, 201);
  const ok = await admin('POST', `/kyc/submissions/${sub2.body.id}/approve`, {});
  assert.equal(ok.body.status, 'approved');
  assert.equal((await admin('POST', `/kyc/submissions/${sub2.body.id}/approve`, {})).status, 409);

  const me = await api('GET', '/v1/me', { token: state.bob });
  assert.equal(me.body.limits.kyc_level, 2);
  assert.equal(me.body.limits.perTxnUsd, 1000);
  assert.equal((await upload(state.bob, 'selfie', fakeJpeg())).body.error.code, 'already_verified');

  const audit = await admin('GET', '/audit');
  const actions = audit.body.data.map((a) => a.action);
  for (const a of ['kyc.approve', 'kyc.reject', 'kyc.view_file']) assert.ok(actions.includes(a), a);
});

test('KYC : pièce déjà validée sur un autre compte -> alerte et validation bloquée', async () => {
  const c = await register({ phone: '0891234567', full_name: 'Usurpateur Test', password: 'motdepasse5', pin: '7391' });
  assert.equal(c.status, 201);
  const sub = await api('POST', '/v1/kyc/submissions', {
    token: c.body.token,
    body: { document_type: 'voter_card', document_number: 'CD12345678', date_of_birth: '1985-01-01', files: await uploadSet(c.body.token) },
  });
  assert.equal(sub.status, 201);
  const list = await admin('GET', '/kyc/submissions');
  assert.equal(list.body.data.find((x) => x.id === sub.body.id).flagged, true);
  const view = await admin('GET', `/kyc/submissions/${sub.body.id}`);
  assert.equal(view.body.duplicates.same_document_number[0].phone, '+243971112222');
  const blocked = await admin('POST', `/kyc/submissions/${sub.body.id}/approve`, {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'duplicate_document');
  const noNote = await admin('POST', `/kyc/submissions/${sub.body.id}/approve`, { override_duplicates: true });
  assert.equal(noNote.body.error.code, 'note_required');
  await admin('POST', `/kyc/submissions/${sub.body.id}/reject`, { reason: 'Pièce déjà utilisée par un autre compte' });
  assert.equal((await q.get('SELECT kyc_level FROM users WHERE phone=?', '+243891234567')).kyc_level, 1);
});

// ---------------- Rapprochement ----------------
const MIN = 60_000;
const bobCdf = async () => (await api('GET', '/v1/wallets', { token: state.bob })).body.data.find((x) => x.currency === 'CDF').balance;
const txnStatus = async (id) => (await q.get('SELECT status FROM transactions WHERE id=?', id)).status;

test('transactions en attente : callback perdu et appel incertain récupérés, blocages signalés', async () => {
  // Callback perdu : l'opérateur a encaissé mais ne prévient pas
  const lost = await api('POST', '/v1/topups', { token: state.bob, body: { amount: 100000, currency: 'CDF', phone: '0821119999', operator: 'mpesa' } });
  // Délai dépassé côté Pay243 alors que l'opérateur a exécuté : la transaction doit rester en attente, pas échouer
  const uncertain = await api('POST', '/v1/topups', { token: state.bob, body: { amount: 150000, currency: 'CDF', phone: '0821118888', operator: 'mpesa' } });
  assert.equal(uncertain.status, 202);
  assert.equal(uncertain.body.status, 'pending');
  // Opérateur muet : ni callback ni statut
  const stuckIn = await api('POST', '/v1/topups', { token: state.bob, body: { amount: 120000, currency: 'CDF', phone: '0821117777', operator: 'mpesa' } });
  const before = await bobCdf();
  const stuckOut = await api('POST', '/v1/withdrawals', { token: state.bob, body: { amount: 50000, currency: 'CDF', pin: '9137', phone: '0821117777', operator: 'mpesa' } });
  assert.equal(stuckOut.status, 202);
  state.recon = { lost: lost.body.id, uncertain: uncertain.body.id, stuckIn: stuckIn.body.id, stuckOut: stuckOut.body.id, beforeOut: before };
  await sleep(60);

  const r1 = await sweepPending({ nowMs: Date.now() + 3 * MIN });
  assert.ok(r1.resolved >= 2);
  assert.equal(await txnStatus(lost.body.id), 'succeeded');
  assert.equal(await txnStatus(uncertain.body.id), 'succeeded');
  assert.equal(await txnStatus(stuckIn.body.id), 'pending'); // trop tôt pour conclure

  const r2 = await sweepPending({ nowMs: Date.now() + 31 * MIN });
  assert.ok(r2.expired >= 1);
  assert.equal(await txnStatus(stuckIn.body.id), 'failed');
  assert.equal(await txnStatus(stuckOut.body.id), 'pending'); // un décaissement n'échoue jamais d'office

  const r3 = await sweepPending({ nowMs: Date.now() + 61 * MIN });
  assert.ok(r3.flagged >= 1);
  assert.equal(await txnStatus(stuckOut.body.id), 'pending');
  const again = await sweepPending({ nowMs: Date.now() + 62 * MIN });
  assert.equal(again.flagged, 0); // pas de doublon d'alerte

  const exc = (await admin('GET', '/reconciliation/exceptions')).body.data;
  assert.ok(exc.find((e) => e.kind === 'collection_expired' && e.transaction.id === stuckIn.body.id));
  assert.ok(exc.find((e) => e.kind === 'payout_stuck' && e.transaction.id === stuckOut.body.id));
});

test('traitement des écarts : validation tardive d\'un encaissement, échec confirmé d\'un retrait', async () => {
  const exc = (await admin('GET', '/reconciliation/exceptions')).body.data;
  const expired = exc.find((e) => e.kind === 'collection_expired' && e.transaction.id === state.recon.stuckIn);
  const stuck = exc.find((e) => e.kind === 'payout_stuck' && e.transaction.id === state.recon.stuckOut);

  assert.equal((await admin('POST', `/reconciliation/exceptions/${expired.id}/resolve`, { action: 'apply_success' })).body.error.code, 'note_required');
  const cdf0 = await bobCdf();
  const ok = await admin('POST', `/reconciliation/exceptions/${expired.id}/resolve`, { action: 'apply_success', note: 'Confirmé sur le portail M-Pesa, réf. vue par la finance' });
  assert.equal(ok.body.status, 'resolved');
  assert.equal(ok.body.resolution, 'applied_success');
  assert.equal(await txnStatus(state.recon.stuckIn), 'succeeded');
  assert.equal(await bobCdf(), cdf0 + 120000);
  assert.equal((await admin('POST', `/reconciliation/exceptions/${expired.id}/resolve`, { action: 'acknowledge', note: 'deuxième traitement' })).status, 409);

  const out = await admin('POST', `/reconciliation/exceptions/${stuck.id}/resolve`, { action: 'apply_failure', note: 'Opérateur confirme : jamais exécuté' });
  assert.equal(out.body.resolution, 'applied_failure');
  assert.equal(await txnStatus(state.recon.stuckOut), 'failed');
  assert.equal(await bobCdf(), cdf0 + 120000 + 50000 + 500); // montant + frais restitués

  const actions = (await admin('GET', '/audit')).body.data.map((a) => a.action);
  assert.ok(actions.includes('recon.applied_success') && actions.includes('recon.applied_failure'));
});

test('rapprochement avec le relevé M-Pesa : écarts détectés, réimport contrôlé', async () => {
  const date = localDate();
  const { start, end } = businessDay(date);
  // Encaissement que l'opérateur a réussi mais que Pay243 attend encore
  const pending = await api('POST', '/v1/topups', { token: state.bob, body: { amount: 70000, currency: 'CDF', phone: '0831117777', operator: 'mpesa' } });

  const ours = await q.all("SELECT * FROM transactions WHERE operator='mpesa' AND method='mobile_money' AND status='succeeded' AND created_at >= ? AND created_at < ? ORDER BY created_at", start, end);
  assert.ok(ours.length >= 4, `au moins 4 opérations M-Pesa réussies (${ours.length})`);
  const dir = (t) => (['topup', 'payment'].includes(t.type) ? 'collect' : 'disburse');
  const line = (ref, id, type, minor, cur, st) => `${ref},${id},${type},${(minor / 100).toFixed(2)},${cur},${st},${new Date().toISOString()}`;
  const [dropped, altered, ...rest] = ours;
  const rows = [
    line(altered.provider_ref, altered.id, dir(altered), altered.amount + 100, altered.currency, 'COMPLETED'),
    ...rest.map((t) => line(t.provider_ref || '', t.id, dir(t), t.amount, t.currency, 'succeeded')),
    line(`mock_mpesa_${pending.body.id}`, pending.body.id, 'collect', 70000, 'CDF', 'succeeded'),
    line('MP-INCONNU-001', '', 'collect', 25000, 'CDF', 'succeeded'),
    line('MP-ECHEC-002', '', 'collect', 10000, 'CDF', 'failed'),
  ];
  const csv = ['provider_ref,reference,type,amount,currency,status,timestamp', ...rows].join('\n');
  const send = (body, qs) => fetch(`${base}/v1/admin/reconciliation/statements?${qs}`, { method: 'POST', headers: { 'Content-Type': 'text/csv', Authorization: `Bearer ${ADMIN_KEY}` }, body })
    .then(async (r) => ({ status: r.status, body: await r.json() }));

  assert.equal((await send(csv, 'operator=mpesa&date=2026-13-45')).status, 400);
  assert.equal((await send('provider_ref,amount\nX,1', `operator=mpesa&date=${date}`)).body.error.code, 'invalid_statement');
  assert.equal((await fetch(`${base}/v1/admin/reconciliation/statements?operator=mpesa&date=${date}`, { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: csv })).status, 401);

  const run = await send(csv, `operator=mpesa&date=${date}`);
  assert.equal(run.status, 201, JSON.stringify(run.body));
  assert.equal(run.body.rows, rows.length);
  assert.equal(run.body.matched, rest.length);
  assert.deepEqual(run.body.summary.exceptions_by_kind, { amount_mismatch: 1, not_at_operator: 1, not_credited: 1, unknown_operator_txn: 1 });
  assert.notEqual(run.body.summary.totals.CDF.difference ?? run.body.summary.totals.USD.difference, undefined);

  const exc = (await admin('GET', '/reconciliation/exceptions')).body.data.filter((e) => e.run_id === run.body.id);
  assert.equal(exc.find((e) => e.kind === 'not_at_operator').transaction.id, dropped.id);
  const notCredited = exc.find((e) => e.kind === 'not_credited');
  const mismatch = exc.find((e) => e.kind === 'amount_mismatch');
  assert.equal((await admin('POST', `/reconciliation/exceptions/${mismatch.id}/resolve`, { action: 'apply_success', note: 'tentative de validation' })).body.error.code, 'amount_mismatch');
  const unknown = exc.find((e) => e.kind === 'unknown_operator_txn');
  assert.equal((await admin('POST', `/reconciliation/exceptions/${unknown.id}/resolve`, { action: 'apply_success', note: 'tentative de validation' })).body.error.code, 'no_transaction');
  const cdf0 = await bobCdf();
  await admin('POST', `/reconciliation/exceptions/${notCredited.id}/resolve`, { action: 'apply_success', note: 'Relevé M-Pesa fait foi : crédit du client' });
  assert.equal(await bobCdf(), cdf0 + 70000);

  const dup = await send(csv, `operator=mpesa&date=${date}`);
  assert.equal(dup.status, 409);
  const replaced = await send(csv, `operator=mpesa&date=${date}&replace=1`);
  assert.equal(replaced.status, 201);
  assert.equal((await q.get('SELECT status FROM recon_runs WHERE id=?', run.body.id)).status, 'superseded');
  assert.equal((await q.get("SELECT COUNT(*) AS n FROM recon_exceptions WHERE run_id=? AND status='open'", run.body.id)).n, 0);
});

test('cantonnement : monnaie électronique en circulation et couverture', async () => {
  const r = await admin('GET', '/reconciliation/safeguarding?trust_USD=999999999');
  const usd = r.body.data.find((x) => x.currency === 'USD');
  const sum = async (owner) => (await q.get('SELECT COALESCE(SUM(balance),0) AS s FROM wallets WHERE owner_type=? AND currency=?', owner, 'USD')).s;
  const inFlight = (await q.get("SELECT COALESCE(SUM(balance),0) AS s FROM wallets WHERE owner_type='system' AND owner_id='payout_pending' AND currency='USD'")).s;
  assert.equal(usd.e_money_outstanding, (await sum('user')) + (await sum('merchant')) + inFlight);
  assert.equal(usd.covered, true);
  assert.equal(usd.coverage, 999999999 - usd.e_money_outstanding);
  assert.equal(r.body.data.find((x) => x.currency === 'CDF').covered, null); // solde bancaire non fourni
  assert.equal((await admin('GET', '/reconciliation/safeguarding?trust_USD=abc')).status, 400);
});

// ---------------- Concurrence (garanties PostgreSQL : verrous de ligne, mises à jour conditionnelles) ----------------
test('concurrence : transferts simultanés au-delà du solde -> un seul passe', async () => {
  const c = await register({ phone: '0821230001', full_name: 'Carine Concurrence', password: 'motdepasse6', pin: '3917' });
  state.carol = c.body.token;
  const top = await api('POST', '/v1/topups', { token: state.carol, body: { amount: 200000, currency: 'CDF' } });
  await waitFor(async () => (await api('GET', `/v1/transactions/${top.body.id}`, { token: state.carol })).body.status === 'succeeded');
  const send = () => api('POST', '/v1/transfers', { token: state.carol, body: { to_phone: '0971112222', amount: 120000, currency: 'CDF', pin: '3917' } });
  const results = await Promise.all([send(), send(), send()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 402, 402]);
  const cdf = (await api('GET', '/v1/wallets', { token: state.carol })).body.data.find((x) => x.currency === 'CDF').balance;
  assert.equal(cdf, 80000);
});

test('concurrence : même Idempotency-Key envoyée deux fois en même temps -> un seul débit', async () => {
  const headers = { 'Idempotency-Key': `idem-${crypto.randomUUID()}` };
  const send = () => api('POST', '/v1/transfers', { token: state.carol, headers, body: { to_phone: '0971112222', amount: 10000, currency: 'CDF', pin: '3917' } });
  const [a, b] = await Promise.all([send(), send()]);
  const codes = [a.status, b.status].sort();
  assert.ok(codes[0] === 201 && [201, 409].includes(codes[1]), `statuts : ${codes}`);
  const replay = await send();
  assert.equal(replay.status, 201);
  const cdf = (await api('GET', '/v1/wallets', { token: state.carol })).body.data.find((x) => x.currency === 'CDF').balance;
  assert.equal(cdf, 70000, 'débité une seule fois');
});

test('concurrence : un lien payé simultanément par wallet et par carte -> un seul encaissement', async () => {
  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 30000, currency: 'CDF', description: 'Course simultanée' } });
  const tok = await api('POST', '/sandbox/cards/tokenize', { body: { number: '4242 4242 4242 4242', exp_month: 12, exp_year: 2030, cvc: '123' } });
  const [w, c, m] = await Promise.all([
    api('POST', `/v1/checkout/${pay.body.id}/pay`, { token: state.carol, body: { method: 'wallet', pin: '3917' } }),
    api('POST', `/v1/checkout/${pay.body.id}/pay`, { body: { method: 'card', token: tok.body.token } }),
    api('POST', `/v1/checkout/${pay.body.id}/pay`, { body: { method: 'mobile_money', phone: '0841230002' } }),
  ]);
  const ok = [w, c, m].filter((r) => r.status === 200);
  assert.equal(ok.length, 1, `réussites : ${[w, c, m].map((r) => r.status)}`);
  await sleep(80); // laisse un éventuel encaissement Mobile Money se dénouer
  const settled = await q.all("SELECT id FROM transactions WHERE payment_id=? AND type='payment' AND status='succeeded'", pay.body.id);
  assert.equal(settled.length, 1);
});

test('concurrence : callback et interrogation de statut simultanés -> crédité une seule fois', async () => {
  const before = await bobCdf();
  const t = await api('POST', '/v1/topups', { token: state.bob, body: { amount: 40000, currency: 'CDF', phone: '0821237777', operator: 'mpesa' } });
  await Promise.all(Array.from({ length: 5 }, () => handleProviderResult({ txnId: t.body.id, status: 'succeeded' })));
  assert.equal(await bobCdf(), before + 40000);
  const entries = await q.all('SELECT * FROM ledger_entries WHERE txn_id=?', t.body.id);
  assert.equal(entries.length, 2);
});

test('base : un solde client ne peut pas devenir négatif, même par une requête directe', async () => {
  const w = await q.get("SELECT id FROM wallets WHERE owner_type='user' ORDER BY balance ASC LIMIT 1");
  await assert.rejects(q.run('UPDATE wallets SET balance = -1 WHERE id=?', w.id), (e) => e.code === '23514');
  const p = await q.get("SELECT id, amount FROM payments WHERE status='succeeded' LIMIT 1");
  await assert.rejects(q.run('UPDATE payments SET refunded_amount = ? WHERE id=?', p.amount + 1, p.id), (e) => e.code === '23514');
});

// ---------------------------------------------------------------------
//  Paramètres du compte
// ---------------------------------------------------------------------
test('paramètres : profil, identifiant @, fuseau, photo, nom verrouillé après KYC', async () => {
  const r = await register({ email: 'sarah.mwamba@test.cd', full_name: 'Sarah Mwamba', password: 'motdepasse8', pin: '7351', device_id: 'device-sarah-0001-test' });
  const tok = r.body.token;
  state.sarah = tok;
  const s = await api('GET', '/v1/me/settings', { token: tok, headers: { 'X-Device-Id': 'device-sarah-0001-test' } });
  assert.equal(s.status, 200);
  assert.equal(s.body.user.timezone, 'Africa/Kinshasa');
  assert.equal(s.body.devices.length, 1);
  assert.equal(s.body.devices[0].current, true);
  assert.equal(s.body.user.notifications.security_email, true);

  const p = await api('PATCH', '/v1/me', { token: tok, body: { full_name: '  Sarah   Mwamba Kalala ', handle: '@Sarah.Mwamba', timezone: 'Africa/Lubumbashi', nationality: 'cd' } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.user.full_name, 'Sarah Mwamba Kalala');
  assert.equal(p.body.user.handle, 'sarah.mwamba');
  assert.equal(p.body.user.timezone, 'Africa/Lubumbashi');
  assert.equal((await api('PATCH', '/v1/me', { token: state.bob, body: { handle: 'sarah.mwamba' } })).body.error.code, 'handle_taken');
  assert.equal((await api('PATCH', '/v1/me', { token: tok, body: { handle: 'a!' } })).body.error.code, 'invalid_handle');
  assert.equal((await api('PATCH', '/v1/me', { token: tok, body: { timezone: 'Mars/Olympus' } })).body.error.code, 'invalid_timezone');

  // Transfert vers @identifiant
  const t = await api('POST', '/v1/transfers', { token: state.bob, body: { to: '@Sarah.Mwamba', amount: 100, currency: 'USD', pin: '9137' } });
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const back = await api('POST', '/v1/transfers', { token: tok, body: { to: 'patrick.ilunga@test.cd', amount: 100, currency: 'USD', pin: '7351' } });
  assert.equal(back.status, 201);

  // Photo : contrôle du contenu réel, pas seulement du Content-Type
  const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
  const put = await fetch(`${base}/v1/me/avatar`, { method: 'PUT', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'image/jpeg' }, body: jpeg });
  assert.equal(put.status, 200);
  assert.match((await put.json()).user.avatar_url, /^data:image\/jpeg;base64,/);
  const fake = await fetch(`${base}/v1/me/avatar`, { method: 'PUT', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'image/png' }, body: Buffer.from('<svg onload=alert(1)>') });
  assert.equal(fake.status, 400);

  // Après vérification d'identité, le nom et la nationalité ne se changent plus librement
  await q.run('UPDATE users SET kyc_level=2 WHERE email=?', 'sarah.mwamba@test.cd');
  assert.equal((await api('PATCH', '/v1/me', { token: tok, body: { full_name: 'Autre Nom' } })).body.error.code, 'name_locked');
  assert.equal((await api('PATCH', '/v1/me', { token: tok, body: { nationality: 'BE' } })).body.error.code, 'nationality_locked');
  assert.equal((await api('PATCH', '/v1/me', { token: tok, body: { timezone: 'Africa/Kinshasa' } })).status, 200);
  await q.run('UPDATE users SET kyc_level=1 WHERE email=?', 'sarah.mwamba@test.cd');
});

test('paramètres : changement d\'email et de numéro vérifiés par code', async () => {
  const tok = state.sarah;
  assert.equal((await api('POST', '/v1/me/email/otp', { token: tok, body: { email: 'grace.mbuyi@test.cd' } })).body.error.code, 'email_taken');
  const otp = await api('POST', '/v1/me/email/otp', { token: tok, body: { email: 'Sarah.K@Test.cd' } });
  assert.equal(otp.status, 201);
  assert.equal(otp.body.channel, 'email');
  assert.equal((await api('POST', '/v1/me/email', { token: tok, body: { email: 'sarah.k@test.cd', otp_code: otp.body.sandbox_code, password: 'faux-mdp' } })).body.error.code, 'invalid_password');
  const ok = await api('POST', '/v1/me/email', { token: tok, body: { email: 'sarah.k@test.cd', otp_code: otp.body.sandbox_code, password: 'motdepasse8' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.user.email, 'sarah.k@test.cd');
  // Le code ne sert qu'une fois
  assert.notEqual((await api('POST', '/v1/me/email', { token: tok, body: { email: 'sarah.k@test.cd', otp_code: otp.body.sandbox_code, password: 'motdepasse8' } })).status, 200);
  assert.equal((await api('POST', '/v1/auth/login', { body: { identifier: 'sarah.k@test.cd', password: 'motdepasse8', device_id: 'device-sarah-0001-test' } })).status, 200);

  assert.equal((await api('POST', '/v1/me/phone/otp', { token: tok, body: { phone: '0812345678' } })).body.error.code, 'phone_taken');
  const sms = await api('POST', '/v1/me/phone/otp', { token: tok, body: { phone: '0991234567' } });
  assert.equal(sms.body.channel, 'sms');
  const ph = await api('POST', '/v1/me/phone', { token: tok, body: { phone: '+243 99 123 4567', otp_code: sms.body.sandbox_code } });
  assert.equal(ph.status, 200, JSON.stringify(ph.body));
  assert.equal(ph.body.user.phone, '+243991234567');
  assert.equal(ph.body.user.phone_verified, true);
  assert.equal(ph.body.user.operator, 'airtel');
});

test('paramètres : adresses, une seule principale', async () => {
  const tok = state.sarah;
  const a1 = await api('POST', '/v1/me/addresses', { token: tok, body: { line1: '12 avenue du Commerce', city: 'Kinshasa', province: 'Kinshasa' } });
  assert.equal(a1.status, 201, JSON.stringify(a1.body));
  assert.equal(a1.body.is_primary, true); // la première devient principale
  const a2 = await api('POST', '/v1/me/addresses', { token: tok, body: { line1: '5 boulevard Kamanyola', city: 'Lubumbashi', country: 'cd' } });
  assert.equal(a2.body.is_primary, false);
  assert.equal((await api('POST', '/v1/me/addresses', { token: tok, body: { city: 'Goma' } })).body.error.code, 'invalid_line1');
  await api('PATCH', `/v1/me/addresses/${a2.body.id}`, { token: tok, body: { is_primary: true, line2: 'Appartement 3' } });
  let list = (await api('GET', '/v1/me/addresses', { token: tok })).body.data;
  assert.deepEqual(list.map((a) => [a.id, a.is_primary]), [[a2.body.id, true], [a1.body.id, false]]);
  assert.equal(list[0].line2, 'Appartement 3');
  await api('DELETE', `/v1/me/addresses/${a2.body.id}`, { token: tok });
  list = (await api('GET', '/v1/me/addresses', { token: tok })).body.data;
  assert.equal(list.length, 1);
  assert.equal(list[0].is_primary, true); // la restante est promue
  assert.equal((await api('DELETE', `/v1/me/addresses/${a2.body.id}`, { token: state.bob })).status, 404);
});

test('paramètres : mot de passe changé -> autres sessions déconnectées ; PIN ; appareils', async () => {
  const old = state.sarah;
  const other = (await api('POST', '/v1/auth/login', { body: { identifier: 'sarah.k@test.cd', password: 'motdepasse8', device_id: 'device-sarah-0001-test' } })).body.token;
  assert.equal((await api('POST', '/v1/me/password', { token: old, body: { current_password: 'mauvais', new_password: 'nouveau-mdp-1' } })).body.error.code, 'invalid_password');
  const ch = await api('POST', '/v1/me/password', { token: old, body: { current_password: 'motdepasse8', new_password: 'nouveau-mdp-1' } });
  assert.equal(ch.status, 200, JSON.stringify(ch.body));
  assert.equal((await api('GET', '/v1/me', { token: old })).status, 401);
  assert.equal((await api('GET', '/v1/me', { token: other })).status, 401);
  assert.equal((await api('GET', '/v1/me', { token: ch.body.token })).status, 200);
  state.sarah = ch.body.token;
  assert.equal((await api('POST', '/v1/auth/login', { body: { identifier: 'sarah.k@test.cd', password: 'motdepasse8' } })).status, 401);

  assert.equal((await api('POST', '/v1/me/pin', { token: state.sarah, body: { current_pin: '7351', new_pin: '1111' } })).body.error.code, 'weak_pin');
  assert.equal((await api('POST', '/v1/me/pin', { token: state.sarah, body: { current_pin: '7351', new_pin: '8264' } })).status, 200);
  assert.equal((await api('POST', '/v1/transfers', { token: state.sarah, body: { to: '@nobody', amount: 1, currency: 'USD', pin: '7351' } })).body.error.code, 'recipient_not_found');

  // Révocation globale : seule la session qui la demande reste ouverte
  const rev = await api('POST', '/v1/me/sessions/revoke', { token: state.sarah, headers: { 'X-Device-Id': 'device-sarah-0001-test' } });
  assert.equal(rev.status, 200);
  assert.equal((await api('GET', '/v1/me', { token: state.sarah })).status, 401);
  state.sarah = rev.body.token;
  const devs = (await api('GET', '/v1/me/devices', { token: state.sarah, headers: { 'X-Device-Id': 'device-sarah-0001-test' } })).body.data;
  assert.deepEqual(devs.map((d) => d.current), [true]);
  assert.equal((await api('DELETE', `/v1/me/devices/${devs[0].id}`, { token: state.sarah })).status, 200);
});

test('passage en entreprise : le solde du particulier passe sur le compte de l\'entreprise', async () => {
  const r = await register({ full_name: 'Gloria Mukendi', password: 'motdepasse5', pin: '3748' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const tok = r.body.token;
  assert.equal((await api('POST', '/v1/transfers', { token: state.bob, body: { to: r.body.user.email, amount: 50, currency: 'USD', pin: '9137' } })).status, 201);
  assert.equal((await api('POST', '/v1/me/business', { token: tok, body: { business_name: 'Gloria Traiteur' } })).status, 200);
  const usd = (await api('GET', '/v1/wallets', { token: tok })).body.data.find((w) => w.currency === 'USD');
  assert.equal(usd.balance, 50, 'POST /v1/me/business (src/routes/settings.js) doit regrouper le solde personnel sur le compte marchand');
});

test('paramètres : notifications, relevé CSV, export, passage en entreprise, fermeture', async () => {
  const tok = state.sarah;
  const n = await api('PUT', '/v1/me/notifications', { token: tok, body: { payments_email: false, product_email: true, security_email: false, inconnu: true } });
  assert.deepEqual(n.body.user.notifications, { payments_email: false, payments_sms: false, security_email: true, product_email: true });

  const months = (await api('GET', '/v1/me/statements', { token: tok })).body.data;
  assert.ok(months.length >= 1);
  const csv = await fetch(`${base}/v1/me/statements/${months[0].month}`, { headers: { Authorization: `Bearer ${tok}` } });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const raw = Buffer.from(await csv.arrayBuffer());
  assert.equal(raw.subarray(0, 3).toString('hex'), 'efbbbf'); // BOM UTF-8 : accents corrects dans Excel
  const text = raw.subarray(3).toString('utf8');
  assert.match(text, /^Date;Référence;Type/);
  assert.match(text, /;transfer;/);
  assert.match(text, /;-1,00;/); // débit de 1,00 $
  const exp = await api('GET', '/v1/me/export', { token: tok });
  assert.equal(exp.body.profile.email, 'sarah.k@test.cd');
  assert.equal(exp.body.addresses.length, 1);
  assert.ok(exp.body.transactions.length >= 2);

  const biz = await api('POST', '/v1/me/business', { token: tok, body: { business_name: 'Sarah Couture' } });
  assert.equal(biz.status, 200, `POST /v1/me/bank-accounts (src/routes/settings.js) ne doit pas consommer la limite partagée « sensitive » (par IP) : limite dédiée par utilisateur. ${JSON.stringify(biz.body)}`);
  assert.equal(biz.body.user.account_type, 'business');
  assert.equal(biz.body.merchant.secret_key, undefined);
  assert.equal(biz.body.merchant.access.status, 'none'); // l'espace marchand s'active sur demande
  const again = await api('POST', '/v1/me/business', { token: tok, body: { business_name: 'Sarah Couture' } });
  assert.equal(again.body.merchant.secret_key, undefined); // pas de second marchand
  // Passée en entreprise, Sarah doit envoyer son document RCCM avant toute nouvelle opération
  assert.deepEqual((await api('GET', '/v1/me', { token: tok })).body.user.missing, ['rccm_document']);
  const doc = await fetch(`${base}/v1/me/business-document`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/pdf' }, body: RCCM_PDF });
  assert.equal(doc.status, 201);

  // Fermeture refusée tant qu'il reste de l'argent
  await api('POST', '/v1/transfers', { token: state.bob, body: { to: '@sarah.mwamba', amount: 250, currency: 'USD', pin: '9137' } });
  assert.equal((await api('POST', '/v1/me/close', { token: tok, body: { password: 'nouveau-mdp-1', confirm: 'FERMER' } })).body.error.code, 'balance_not_zero');
  await api('POST', '/v1/transfers', { token: tok, body: { to: 'patrick.ilunga@test.cd', amount: 250, currency: 'USD', pin: '8264' } });
  assert.equal((await api('POST', '/v1/me/close', { token: tok, body: { password: 'nouveau-mdp-1' } })).body.error.code, 'confirmation_required');
  const closed = await api('POST', '/v1/me/close', { token: tok, body: { password: 'nouveau-mdp-1', confirm: 'FERMER', reason: 'test' } });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal((await api('GET', '/v1/me', { token: tok })).status, 401);
  assert.equal((await api('POST', '/v1/auth/login', { body: { identifier: 'sarah.k@test.cd', password: 'nouveau-mdp-1' } })).body.error.code, 'account_closed');
  assert.equal((await api('POST', '/v1/transfers', { token: state.bob, body: { to: '@sarah.mwamba', amount: 100, currency: 'USD', pin: '9137' } })).body.error.code, 'recipient_not_found');
});

// ---------------------------------------------------------------------
//  Emails transactionnels et mot de passe oublié
// ---------------------------------------------------------------------
test('emails : bienvenue, nouvel appareil, préférences de paiement respectées', async () => {
  const { outbox } = await import('../src/providers/email/index.js');
  const mails = (to) => outbox.filter((m) => m.to === to);
  const r = await register({ email: 'nadia.kasongo@test.cd', full_name: 'Nadia Kasongo', password: 'motdepasse4', pin: '5173' });
  assert.equal(r.status, 201);
  const welcome = mails('nadia.kasongo@test.cd').find((m) => m.tag === 'account');
  assert.match(welcome.subject, /Bienvenue sur Pay243/);
  assert.match(welcome.html, /Vérifier mon identité/); // l'activation passe par la vérification d'identité
  assert.match(welcome.text, /Bienvenue, Nadia/);
  const biz = await register({ account_type: 'business', email: 'vente@kinshoes.cd', business_name: 'Kin Shoes', full_name: 'Rachel Mbala', password: 'motdepasse4', pin: '5173' });
  const bizWelcome = mails('vente@kinshoes.cd').find((m) => m.tag === 'account');
  assert.match(bizWelcome.subject, /Kin Shoes/);
  assert.doesNotMatch(bizWelcome.html + bizWelcome.text, /sk_(test|live)_/); // jamais de clé par email
  assert.match(bizWelcome.text, /Outils vendeur/); // l'espace marchand se demande depuis les paramètres
  assert.ok(biz.body.user.id);

  // Nouvel appareil : code, puis alerte de sécurité une fois l'appareil validé
  const first = await api('POST', '/v1/auth/login', { body: { identifier: 'nadia.kasongo@test.cd', password: 'motdepasse4', device_id: 'nadia-new-laptop-0001', device_label: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130' } });
  assert.equal(first.status, 403);
  const ok = await api('POST', '/v1/auth/login', { body: { identifier: 'nadia.kasongo@test.cd', password: 'motdepasse4', device_id: 'nadia-new-laptop-0001', device_label: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130', otp_code: first.body.error.details.sandbox_code } });
  assert.equal(ok.status, 200);
  const alert = mails('nadia.kasongo@test.cd').find((m) => m.tag === 'security');
  assert.match(alert.subject, /Nouvelle connexion/);
  assert.match(alert.text, /Chrome sur Windows/);

  // Argent reçu : email selon les préférences
  await api('POST', '/v1/transfers', { token: state.bob, body: { to: 'nadia.kasongo@test.cd', amount: 100, currency: 'USD', pin: '9137', note: 'Remboursement' } });
  const recu = mails('nadia.kasongo@test.cd').filter((m) => m.tag === 'payments');
  assert.equal(recu.length, 1);
  assert.match(recu[0].text, /Remboursement/);
  await api('PUT', '/v1/me/notifications', { token: ok.body.token, body: { payments_email: false } });
  await api('POST', '/v1/transfers', { token: state.bob, body: { to: 'nadia.kasongo@test.cd', amount: 100, currency: 'USD', pin: '9137' } });
  assert.equal(mails('nadia.kasongo@test.cd').filter((m) => m.tag === 'payments').length, 1);
  state.nadia = ok.body.token;
});

test('mot de passe oublié : code par email, sessions fermées, aucune fuite d\'information', async () => {
  const { outbox } = await import('../src/providers/email/index.js');
  const unknown = await api('POST', '/v1/auth/password/forgot', { body: { email: 'inconnu@test.cd' } });
  assert.equal(unknown.status, 200); // même réponse qu'un compte existant
  assert.equal(unknown.body.sandbox_code, undefined);
  assert.equal(outbox.filter((m) => m.to === 'inconnu@test.cd').length, 0);

  const f = await api('POST', '/v1/auth/password/forgot', { body: { email: 'Nadia.Kasongo@test.cd' } });
  assert.equal(f.status, 200);
  assert.match(f.body.sandbox_code, /^\d{6}$/);
  assert.match(outbox.at(-1).subject, /réinitialisation/);
  assert.equal((await api('POST', '/v1/auth/password/reset', { body: { email: 'nadia.kasongo@test.cd', otp_code: '000000', new_password: 'nouveau-mdp-9' } })).body.error.code, 'invalid_otp');
  assert.equal((await api('POST', '/v1/auth/password/reset', { body: { email: 'nadia.kasongo@test.cd', otp_code: f.body.sandbox_code, new_password: 'court' } })).body.error.code, 'weak_password');
  const answers = SECURITY.map(({ question, answer }) => ({ question, answer })); // code email + questions de sécurité
  const r = await api('POST', '/v1/auth/password/reset', { body: { email: 'nadia.kasongo@test.cd', otp_code: f.body.sandbox_code, new_password: 'nouveau-mdp-9', device_id: 'nadia-phone-000000001', answers } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await api('GET', '/v1/me', { token: state.nadia })).status, 401); // ancienne session fermée
  assert.equal((await api('GET', '/v1/me', { token: r.body.token })).status, 200);
  assert.equal((await api('POST', '/v1/auth/login', { body: { identifier: 'nadia.kasongo@test.cd', password: 'motdepasse4' } })).status, 401);
  assert.equal((await api('POST', '/v1/auth/login', { body: { identifier: 'nadia.kasongo@test.cd', password: 'nouveau-mdp-9', device_id: 'nadia-phone-000000001' } })).status, 200);
  assert.match(outbox.filter((m) => m.to === 'nadia.kasongo@test.cd').at(-1).subject, /réinitialisé/);
  // Le code ne sert qu'une fois
  assert.notEqual((await api('POST', '/v1/auth/password/reset', { body: { email: 'nadia.kasongo@test.cd', otp_code: f.body.sandbox_code, new_password: 'encore-un-mdp', answers } })).status, 200);
});

test('codes jamais renvoyés par l\'API quand un vrai fournisseur envoie les messages', async () => {
  const { config, exposesCodes } = await import('../src/config.js');
  assert.equal(exposesCodes('email'), true); // pilote mock : démo et tests
  const saved = { email: config.email.driver, mode: config.mode };
  try {
    config.email.driver = 'resend';
    assert.equal(exposesCodes('email'), false);
    assert.equal(exposesCodes('sms'), true); // SMS toujours simulé
    config.email.driver = 'mock'; config.mode = 'live';
    assert.equal(exposesCodes('email'), false);
  } finally { config.email.driver = saved.email; config.mode = saved.mode; }
});

// ---------------------------------------------------------------------
//  Back-office : équipe, rôles et permissions
// ---------------------------------------------------------------------
const bo = (token) => (method, path, body) => api(method, `/v1/admin${path}`, { token, body });

test('back-office : accès uniquement par clé, plus de comptes ni de mots de passe', async () => {
  // Sans clé, avec une clé inconnue ou avec un jeton du wallet : refusé
  assert.equal((await api('GET', '/v1/admin/me')).status, 401);
  assert.equal((await bo('adm_inconnue_0123456789abcdefghij')('GET', '/me')).body.error.code, 'invalid_admin_key');
  assert.equal((await api('GET', '/v1/admin/me', { token: state.bob })).status, 401);
  // Une clé n'ouvre pas le wallet
  assert.equal((await api('GET', '/v1/me', { token: ADMIN_KEY })).status, 401);
  // La connexion par email et mot de passe et la gestion de l'équipe n'existent plus
  assert.equal((await api('POST', '/v1/admin/auth/login', { body: { email: 'chef@pay243.com', password: 'x' } })).status, 401);
  assert.equal((await bo(ADMIN_KEY)('POST', '/auth/password', { current_password: 'a', new_password: 'b' })).status, 404);
  assert.equal((await bo(ADMIN_KEY)('GET', '/staff')).status, 404);
  const me = (await bo(ADMIN_KEY)('GET', '/me')).body;
  assert.equal(me.role, 'super_admin');
  assert.equal(me.via, 'key');
  assert.equal(me.permissions.includes('staff.view'), false);
  const dash = await bo(ADMIN_KEY)('GET', '/dashboard');
  assert.equal(dash.status, 200);
  assert.ok(dash.body.users.total >= 1);
  assert.equal(dash.body.mode, 'sandbox');
});

test('back-office : chaque clé porte un rôle et ses permissions', async () => {
  // Administrateur : toutes les opérations, sauf les paramètres de la plateforme
  const a = bo(ADMIN_ROLE_KEY);
  assert.equal((await a('GET', '/me')).body.role, 'admin');
  assert.equal((await a('PUT', '/settings', { 'fx.usd_to_cdf': 3000 })).status, 403);

  // Support : consultation et aide, sans suspension, KYC ni journal
  const s = bo(SUPPORT_KEY);
  const found = await s('GET', '/users?q=patrick.ilunga');
  assert.equal(found.status, 200);
  const patrick = found.body.data[0];
  assert.equal(patrick.email, 'patrick.ilunga@test.cd');
  assert.equal((await s('GET', `/users/${patrick.id}`)).body.wallets.length, 2);
  assert.equal((await s('POST', `/users/${patrick.id}/unlock-pin`, {})).status, 200);
  assert.equal((await s('POST', `/users/${patrick.id}/suspend`, { reason: 'Test de permission' })).status, 403);
  assert.equal((await s('GET', '/kyc/submissions')).status, 403);
  assert.equal((await s('GET', '/audit')).status, 403);
  assert.ok((await s('GET', '/transactions?limit=5')).body.data.length > 0);
});

test('back-office : suspension d\'un compte et de son espace marchand', async () => {
  const a = bo(ADMIN_ROLE_KEY);
  const biz = await register({ account_type: 'business', email: 'boutique.suspendue@test.cd', business_name: 'Boutique Suspendue', full_name: 'Paul Kabeya', password: 'motdepasse6', pin: '3816', device_id: 'paul-device-000000001' });
  const uid = biz.body.user.id;
  const sk = await openMerchant(biz.body.token);
  assert.equal((await a('POST', `/users/${uid}/suspend`, { reason: 'x' })).body.error.code, 'reason_required');
  assert.equal((await a('POST', `/users/${uid}/suspend`, { reason: 'Activité suspecte signalée' })).status, 200);
  assert.equal((await api('GET', '/v1/me', { token: biz.body.token })).status, 401);
  assert.equal((await api('POST', '/v1/auth/login', { body: { identifier: 'boutique.suspendue@test.cd', password: 'motdepasse6', device_id: 'paul-device-000000001' } })).body.error.code, 'account_disabled');
  assert.equal((await api('POST', '/v1/payments', { token: sk, body: { amount: 100, currency: 'USD' } })).body.error.code, 'merchant_suspended');
  assert.equal((await api('POST', '/v1/transfers', { token: state.bob, body: { to: 'boutique.suspendue@test.cd', amount: 100, currency: 'USD', pin: '9137' } })).body.error.code, 'recipient_not_found');
  assert.equal((await a('POST', `/users/${uid}/reactivate`, { reason: 'Vérification faite, rien à signaler' })).status, 200);
  assert.equal((await api('POST', '/v1/auth/login', { body: { identifier: 'boutique.suspendue@test.cd', password: 'motdepasse6', device_id: 'paul-device-000000001' } })).status, 200);
  assert.equal((await api('POST', '/v1/payments', { token: sk, body: { amount: 100, currency: 'USD' } })).status, 201);
  const m = (await a('GET', '/merchants?q=Boutique Suspendue')).body.data[0];
  assert.equal((await a('POST', `/merchants/${m.id}/revoke-keys`, { reason: 'Clé exposée publiquement' })).body.revoked, 1);
  assert.equal((await api('POST', '/v1/payments', { token: sk, body: { amount: 100, currency: 'USD' } })).status, 401);
  const audit = (await bo(ADMIN_KEY)('GET', '/audit?action=user.')).body.data;
  assert.ok(audit.some((x) => x.action === 'user.suspend' && x.actor === 'Amani Admin (clé)' && x.details.reason === 'Activité suspecte signalée'));
});

test('back-office : paramètres de la plateforme appliqués à chaud (super administrateur)', async () => {
  const sa = bo(ADMIN_KEY);
  const before = (await api('GET', '/v1/wallets', { token: state.bob })).body.fx.usd_to_cdf;
  const up = await sa('PUT', '/settings', { 'fx.usd_to_cdf': 3100, 'fees.withdrawal_percent': 1.5 });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal((await api('GET', '/v1/wallets', { token: state.bob })).body.fx.usd_to_cdf, 3100);
  assert.equal((await sa('PUT', '/settings', { 'kyc.1.per_txn_usd': 999999 })).body.error.code, 'invalid_setting'); // > plafond journalier
  assert.equal((await sa('PUT', '/settings', { 'inconnu': 1 })).body.error.code, 'unknown_setting');
  assert.equal((await sa('PUT', '/settings', { 'signup.enabled': false })).status, 200);
  assert.equal((await api('POST', '/v1/auth/otp', { body: { email: 'ferme@test.cd' } })).body.error.code, 'signup_closed');
  // Retour aux valeurs par défaut
  await sa('PUT', '/settings', { 'fx.usd_to_cdf': null, 'fees.withdrawal_percent': null, 'signup.enabled': null });
  assert.equal((await api('GET', '/v1/wallets', { token: state.bob })).body.fx.usd_to_cdf, before);
  assert.equal((await api('POST', '/v1/auth/otp', { body: { email: 'ouvert@test.cd' } })).status, 201);
  const audit = (await sa('GET', '/audit?action=settings')).body.data;
  assert.ok(audit.length >= 2);
});

// ---------------------------------------------------------------------
//  Activation : aucune opération avant la validation de l'identité
// ---------------------------------------------------------------------
test('compte non activé : aucune opération avant la validation de l\'identité par l\'équipe', async () => {
  const r = await register({ activate: false, email: 'nouveau.client@test.cd', full_name: 'Nouveau Client', password: 'motdepasse7', pin: '5926', phone: '0823456781' });
  assert.equal(r.status, 201);
  assert.equal(r.body.user.activated, false);
  const tok = r.body.token;
  const me = await api('GET', '/v1/me', { token: tok });
  assert.equal(me.body.verification.status, 'required');
  // Toutes les opérations sont refusées
  for (const [path, body] of [
    ['/v1/topups', { amount: 1000, currency: 'CDF' }],
    ['/v1/transfers', { to: 'patrick.ilunga@test.cd', amount: 100, currency: 'USD', pin: '5926' }],
    ['/v1/withdrawals', { amount: 100, currency: 'CDF', pin: '5926' }],
    ['/v1/conversions', { from_currency: 'USD', to_currency: 'CDF', amount: 100, pin: '5926' }],
    ['/v1/merchants', { name: 'Boutique Avant Activation' }],
  ]) {
    const x = await api('POST', path, { token: tok, body });
    assert.equal(x.status, 403, `${path} ${JSON.stringify(x.body)}`);
    assert.equal(x.body.error.code, 'account_not_verified');
  }
  // On ne peut pas non plus lui envoyer d'argent
  const toHim = await api('POST', '/v1/transfers', { token: state.bob, body: { to: 'nouveau.client@test.cd', amount: 100, currency: 'USD', pin: '9137' } });
  assert.equal(toHim.body.error.code, 'recipient_not_verified');
  // Consultation, paramètres et vérification d'identité restent possibles
  assert.equal((await api('GET', '/v1/wallets', { token: tok })).status, 200);
  assert.equal((await api('PATCH', '/v1/me', { token: tok, body: { handle: 'nouveau.client' } })).status, 200);

  // Envoi de la pièce : statut « en cours »
  const sub = await api('POST', '/v1/kyc/submissions', { token: tok, body: { document_type: 'passport', document_number: 'OB7654321', date_of_birth: '1992-04-12', files: await uploadSet(tok) } });
  assert.equal(sub.status, 201, JSON.stringify(sub.body));
  assert.equal((await api('GET', '/v1/me', { token: tok })).body.verification.status, 'pending');
  const pending = await api('POST', '/v1/topups', { token: tok, body: { amount: 1000, currency: 'CDF' } });
  assert.match(pending.body.error.message, /en cours de vérification/);

  // Un compte entreprise non activé ne peut pas encaisser par API
  const biz = await register({ activate: false, account_type: 'business', email: 'atelier.nouveau@test.cd', business_name: 'Atelier Nouveau', full_name: 'Joseph Mutombo', password: 'motdepasse7', pin: '5926' });
  const bizSk = await openMerchant(biz.body.token, { direct: true });
  assert.equal((await api('POST', '/v1/payments', { token: bizSk, body: { amount: 500, currency: 'USD' } })).body.error.code, 'account_not_verified');

  // Validation par l'équipe : le compte est activé et l'utilisateur prévenu
  const { outbox } = await import('../src/providers/email/index.js');
  const ok = await api('POST', `/v1/admin/kyc/submissions/${sub.body.id}/approve`, { token: ADMIN_KEY, body: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const after = await api('GET', '/v1/me', { token: tok });
  assert.equal(after.body.user.activated, true);
  assert.equal(after.body.verification.status, 'verified');
  assert.match(outbox.filter((m) => m.to === 'nouveau.client@test.cd').at(-1).subject, /activé/);
  assert.equal((await api('POST', '/v1/topups', { token: tok, body: { amount: 1000, currency: 'CDF' } })).status, 202);

  // Activation manuelle par un administrateur (niveau KYC 2), et retrait de l'activation
  const bizId = biz.body.user.id;
  assert.equal((await api('POST', `/v1/admin/users/${bizId}/kyc-level`, { token: ADMIN_KEY, body: { level: 2, reason: 'Dossier vérifié en agence' } })).body.user.activated, true);
  assert.equal((await api('POST', '/v1/payments', { token: bizSk, body: { amount: 500, currency: 'USD' } })).status, 201);
  assert.equal((await api('POST', `/v1/admin/users/${bizId}/kyc-level`, { token: ADMIN_KEY, body: { level: 1, reason: 'Pièce expirée, nouvelle vérification requise' } })).body.user.activated, false);
  assert.equal((await api('POST', '/v1/payments', { token: bizSk, body: { amount: 500, currency: 'USD' } })).body.error.code, 'account_not_verified');
});

test('back-office : transactions complètes et commissions Pay243 (somme exacte)', async () => {
  const tx = await api('GET', '/v1/admin/transactions?currency=USD&limit=5', { token: ADMIN_KEY });
  assert.equal(tx.status, 200, JSON.stringify(tx.body));
  assert.ok(tx.body.total > 5 && tx.body.data.length === 5); // pagination : total sur tout le filtre
  const usdTotals = tx.body.totals.find((t) => t.currency === 'USD');
  assert.ok(usdTotals.fees > 0);
  const page2 = await api('GET', '/v1/admin/transactions?currency=USD&limit=5&offset=5', { token: ADMIN_KEY });
  assert.notEqual(page2.body.data[0].id, tx.body.data[0].id);
  const pay = (await api('GET', '/v1/admin/transactions?type=payment&currency=USD&q=MHM-681749', { token: ADMIN_KEY })).body.data;
  assert.equal(pay[0].payment.order_refs[0], '514687-MHM-681749'); // recherche par n° de vente
  assert.equal((await api('GET', '/v1/admin/transactions?from=pas-une-date', { token: ADMIN_KEY })).body.error.code, 'invalid_date');

  const cm = await api('GET', '/v1/admin/commissions', { token: ADMIN_KEY });
  assert.equal(cm.status, 200, JSON.stringify(cm.body));
  for (const c of cm.body.currencies) {
    // Sans filtre : la somme des commissions nettes est exactement le solde du compte commissions
    assert.equal(c.net, c.balance, `commissions ${c.currency}`);
    assert.equal(c.net, c.by_type.reduce((s, t) => s + t.net, 0));
  }
  const usd = cm.body.currencies.find((c) => c.currency === 'USD');
  assert.ok(usd.by_type.find((t) => t.type === 'payment').earned > 0);
  assert.ok(usd.by_merchant.length >= 1);
  const line = cm.body.data.find((c) => c.type === 'payment');
  assert.ok(line.merchant_name && line.rate > 0);
  // Un retrait Mobile Money échoué : ses frais apparaissent puis sont restitués
  assert.ok(cm.body.currencies.some((c) => c.restituted > 0));

  const csv = await fetch(`${base}/v1/admin/commissions?format=csv&currency=USD`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` } });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(await csv.text(), /Commission sur paiement/);
  const txCsv = await fetch(`${base}/v1/admin/transactions?format=csv`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` } });
  assert.match(await txCsv.text(), /Frais Pay243/);
  // Le support voit les transactions, pas les revenus de Pay243
  assert.equal((await api('GET', '/v1/admin/commissions', { token: state.alice })).status, 401);
});

test('marchand : le détail de la commande (objet, articles, HT, TVA, référence) est montré au client et au marchand', async () => {
  const details = {
    title: 'Commande d’impression',
    items: [{ label: 'Rapport.pdf — A4 couleur', quantity: 2, amount: 50, info: '12 pages, recto-verso' }],
    subtotal: 100, tax: 16, tax_label: 'TVA 16 %',
    fields: [{ label: 'Livraison', value: 'Retrait sur place' }],
  };
  // HT + TVA doit égaler le montant ; un article sans libellé est refusé
  assert.equal((await api('POST', '/v1/payments', { token: state.sk, body: { amount: 120, currency: 'USD', details } })).body.error.code, 'invalid_details');
  assert.equal((await api('POST', '/v1/payments', { token: state.sk, body: { amount: 116, currency: 'USD', details: { items: [{ quantity: 1 }] } } })).body.error.code, 'invalid_details');

  const pay = await api('POST', '/v1/payments', { token: state.sk, body: { amount: 116, currency: 'USD', description: 'Impression 1 document(s)', reference: 'PAY-TEST-DETAIL', order_refs: ['IMP-TEST-1'], details } });
  assert.equal(pay.status, 201, JSON.stringify(pay.body));
  assert.deepEqual(pay.body.details, details);
  const paid = await api('POST', `/v1/checkout/${pay.body.id}/pay`, { token: state.bob, body: { method: 'wallet', pin: '9137' } });
  assert.equal(paid.body.status, 'succeeded', JSON.stringify(paid.body));

  for (const token of [state.bob, state.alice]) { // client (débit) et marchand (crédit)
    const list = await api('GET', '/v1/transactions?limit=10', { token });
    const t = list.body.data.find((x) => x.payment_id === pay.body.id && x.type === 'payment');
    assert.ok(t, 'opération du paiement dans l’historique');
    assert.equal(t.order.reference, 'PAY-TEST-DETAIL');
    assert.deepEqual(t.order.order_refs, ['IMP-TEST-1']);
    assert.deepEqual(t.order.details, details);
    assert.deepEqual((await api('GET', `/v1/transactions/${t.id}`, { token })).body.order.details, details);
  }

  // Complété ou effacé après coup par le site marchand
  const upd = await api('POST', `/v1/payments/${pay.body.id}`, { token: state.sk, body: { details: { title: 'Commande d’impression', subtotal: 100, tax: 16 } } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.details.items, undefined);
  assert.equal((await api('POST', `/v1/payments/${pay.body.id}`, { token: state.sk, body: { details: null } })).body.details, null);
});

test('grand livre équilibré (partie double)', async () => {
  await sleep(100);
  for (const row of await auditLedger()) assert.equal(row.total, 0, `devise ${row.currency} déséquilibrée`);
  const sums = await q.all('SELECT e.txn_id FROM ledger_entries e JOIN wallets w ON w.id = e.wallet_id GROUP BY e.txn_id, w.currency HAVING SUM(e.amount) != 0');
  assert.equal(sums.length, 0);
});
