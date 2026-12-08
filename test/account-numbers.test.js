// Numéros de compte lisibles : AAAAMMJJ|PAY243|NNNNNNNN-R# pour les utilisateurs, AAAAMMJJ|MCH|NNNNNNNN-R# pour les espaces marchands.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.RATE_LIMIT_AUTH = '1000';
process.env.RATE_LIMIT_OTP = '1000';
const ADMIN_KEY = 'adm_test_accountnumbers_0123456789';
process.env.ADMIN_KEYS = `numeros:${ADMIN_KEY}`;

const { openDb, closeDb, q } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');
const { MIGRATIONS } = await import('../src/migrations.js');

let server; let base;
before(async () => { await openDb({}); server = createApp().listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.close(); await closeDb(); });

async function api(method, path, { token, body } = {}) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}
const admin = (method, path) => api(method, `/v1/admin${path}`, { token: ADMIN_KEY });

let seq = 0;
async function register(extra) {
  seq += 1;
  const email = `numero${seq}@test.cd`;
  const otp = await api('POST', '/v1/auth/otp', { body: { email, purpose: 'register' } });
  const security_questions = [['birth_city', 'Goma'], ['first_school', 'Lycée Wima'], ['mother_maiden', 'Mbuyi']].map(([question, answer]) => ({ question, answer, answer_confirm: answer }));
  const emergency_contact = { full_name: 'Contact Urgence', address: '1, avenue de la Paix, Kinshasa', phone: `08970002${String(seq).padStart(2, '0')}`, email: `urgence${seq}@proche.cd`, relation: 'Parent' };
  const r = await api('POST', '/v1/auth/register', { body: {
    account_type: 'personal', full_name: `Titulaire Numero ${seq}`, phone: `08960002${String(seq).padStart(2, '0')}`, password: 'motdepasse7', pin: '7391',
    security_questions, emergency_contact, ...extra, email, otp_code: otp.body.sandbox_code,
  } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}

const today = () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 10).replace(/-/g, '');
const USER_RE = /^(\d{8})\|PAY243\|(\d{8})-(\d+)#$/;
const MCH_RE = /^(\d{8})\|MCH\|(\d{8})-(\d+)#$/;

test('numéro de compte : format, rang d\'enregistrement, marchand, recherche back-office', async () => {
  const a = await register();
  const b = await register({
    account_type: 'business', business_name: 'Numéros SARL',
    business: { rccm: 'CD/KNG/RCCM/26-B-77001', address: '12, avenue du Commerce, Gombe', city: 'Kinshasa', phone: '0812345678', email: 'contact@numeros.cd', fax: '0812345679', website: 'www.numeros.cd' },
  });

  // Utilisateur : date d'inscription (Kinshasa) | PAY243 | 8 chiffres - rang #
  const ma = a.user.account_no.match(USER_RE);
  const mb = b.user.account_no.match(USER_RE);
  assert.ok(ma, a.user.account_no);
  assert.ok(mb, b.user.account_no);
  assert.equal(ma[1], today());
  assert.equal(Number(mb[3]), Number(ma[3]) + 1, 'rang suivant pour le compte suivant');

  // Espace marchand : extension MCH, rang compté à part
  assert.match(b.merchant.account_no, MCH_RE);
  const me = (await api('GET', '/v1/merchants/me', { token: b.token })).body;
  assert.equal(me.account_no, b.merchant.account_no);
  const settings = (await api('GET', '/v1/me/settings', { token: b.token })).body;
  assert.equal(settings.user.account_no, b.user.account_no);
  assert.equal(settings.merchant.account_no, b.merchant.account_no);
  assert.equal((await api('GET', '/v1/me',{ token: a.token })).body.user.account_no, a.user.account_no);

  // Back-office : affiché dans la fiche et retrouvé par la recherche (numéro entier ou partie)
  const detail = (await admin('GET', `/users/${b.user.id}`)).body;
  assert.equal(detail.user.account_no, b.user.account_no);
  assert.equal(detail.merchant.account_no, b.merchant.account_no);
  const found = (await admin('GET', `/users?q=${encodeURIComponent(a.user.account_no)}`)).body.data;
  assert.deepEqual(found.map((u) => u.id), [a.user.id]);
  const part = a.user.account_no.split('|')[2]; // « NNNNNNNN-R# »
  assert.ok((await admin('GET', `/users?q=${encodeURIComponent(part)}`)).body.data.some((u) => u.id === a.user.id));
  const merchants = (await admin('GET', `/merchants?q=${encodeURIComponent(b.merchant.account_no)}`)).body.data;
  assert.deepEqual(merchants.map((m) => m.account_no), [b.merchant.account_no]);
});

test('numéro de compte de chaque service : …|SRV|…, wallet, espace marchand, back-office', async () => {
  const b = await register({
    account_type: 'business', business_name: 'Services Numérotés SARL',
    business: { rccm: 'CD/KNG/RCCM/26-B-77002', address: '12, avenue du Commerce, Gombe', city: 'Kinshasa', phone: '0812345678', email: 'contact@services.cd', fax: '0812345679', website: 'www.services.cd' },
  });
  await q.run('UPDATE users SET activated_at=? WHERE id=?', new Date().toISOString(), b.user.id);
  const up = await fetch(`${base}/v1/me/business-document`, { method: 'POST', headers: { Authorization: `Bearer ${b.token}`, 'Content-Type': 'application/pdf' }, body: Buffer.from('%PDF-1.4\n%%EOF\n') });
  assert.equal(up.status, 201);
  assert.equal((await api('POST', `/v1/admin/merchants/${b.merchant.id}/access`, { token: ADMIN_KEY, body: { action: 'enable', reason: 'Dossier vérifié' } })).status, 200);

  const ventes = (await api('POST', '/v1/merchants/me/units', { token: b.token, body: { name: 'Ventes' } })).body;
  const livraison = (await api('POST', '/v1/merchants/me/units', { token: b.token, body: { name: 'Livraison' } })).body;
  const SRV_RE = /^(\d{8})\|SRV\|(\d{8})-(\d+)#$/;
  const mv = ventes.account_no.match(SRV_RE);
  const ml = livraison.account_no.match(SRV_RE);
  assert.ok(mv, ventes.account_no);
  assert.ok(ml, livraison.account_no);
  assert.equal(mv[1], today());
  assert.equal(Number(ml[3]), Number(mv[3]) + 1, 'rang suivant pour le service suivant');

  // Liste des services, choix des wallets et wallet ouvert
  const units = (await api('GET', '/v1/merchants/me/units', { token: b.token })).body;
  assert.deepEqual(units.data.map((u) => u.account_no), [ventes.account_no, livraison.account_no]);
  const w = (await api('GET', `/v1/wallets?unit_id=${ventes.id}`, { token: b.token })).body;
  assert.equal(w.account.account_no, ventes.account_no);
  assert.equal(w.accounts.find((a) => a.id === livraison.id).account_no, livraison.account_no);
  assert.equal((await api('GET', '/v1/wallets', { token: b.token })).body.account.account_no, null, 'compte principal : numéro du titulaire côté app');

  // Back-office : fiche et recherche par le numéro d'un service
  const detail = (await admin('GET', `/users/${b.user.id}`)).body;
  assert.ok(detail.unit_wallets.some((x) => x.account_no === ventes.account_no));
  assert.deepEqual((await admin('GET', `/users?q=${encodeURIComponent(livraison.account_no)}`)).body.data.map((u) => u.id), [b.user.id]);
  assert.deepEqual((await admin('GET', `/merchants?q=${encodeURIComponent(livraison.account_no)}`)).body.data.map((m) => m.id), [b.merchant.id]);
});

test('migration : les comptes existants sont numérotés dans l\'ordre d\'inscription', async () => {
  // Rejoue la numérotation de la migration sur les comptes présents (dont un compte « ancien », créé avant tous les autres).
  await q.run(`INSERT INTO users (id, phone, full_name, password_hash, pin_hash, created_at) VALUES ('usr_ancien', '+243899999999', 'Compte Ancien', 'x', 'x', '2025-03-04T23:30:00.000Z')`);
  const sql = MIGRATIONS.find((m) => m.version === 21).sql;
  const backfill = sql.match(/WITH r AS \(SELECT id, created_at, ROW_NUMBER\(\)[^;]*FROM users\)[^;]*;/)[0];
  await q.run(backfill);
  const rows = await q.all('SELECT id, account_no FROM users ORDER BY created_at, id');
  rows.forEach((r, i) => {
    const m = r.account_no.match(USER_RE);
    assert.ok(m, r.account_no);
    assert.equal(Number(m[3]), i + 1);
  });
  // 23 h 30 UTC le 4 mars = 0 h 30 le 5 mars à Kinshasa
  assert.equal(rows[0].id, 'usr_ancien');
  assert.match(rows[0].account_no, /^20250305\|PAY243\|\d{8}-1#$/);
  assert.equal(new Set(rows.map((r) => r.account_no)).size, rows.length, 'numéros uniques');
});
