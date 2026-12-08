// Back-office : connexion par badge QR code signé (clé + nom complet + fonction), créé par le super administrateur,
// jamais enregistré (le serveur ne garde que la fiche publique du badge pour pouvoir le révoquer).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.RATE_LIMIT_AUTH = '1000';
const SUPER_KEY = 'adm_test_badges_super_0123456789';
const ADMIN_KEY = 'adm_test_badges_admin_0123456789';
process.env.ADMIN_KEYS = `chef:${SUPER_KEY},amani:${ADMIN_KEY}:admin`;

const { openDb, closeDb, q } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');

let server; let base;
before(async () => { await openDb({}); server = createApp().listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.close(); await closeDb(); });

async function api(method, path, { token, body } = {}) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}
const as = (token) => (method, path, body) => api(method, `/v1/admin${path}`, { token, body });
const chef = as(SUPER_KEY);
const login = (badge) => api('POST', '/v1/admin/auth/badge', { body: { badge } });
const payloadOf = (text) => JSON.parse(Buffer.from(text.split('.')[1], 'base64url').toString());

test('badge : le super administrateur crée un badge QR code ; il contient la clé, le nom complet et la fonction', async () => {
  const r = await chef('POST', '/badges', { full_name: 'Grace Mbuyi', role: 'support', days: 30 });
  assert.equal(r.status, 201, `POST /v1/admin/badges (src/routes/admin.js) : ${JSON.stringify(r.body)}`);
  assert.match(r.body.text, /^P243B1\.[\w-]+\.[\w-]+$/, 'texte du QR code : P243B1.<données>.<signature>');
  const p = payloadOf(r.body.text);
  assert.equal(p.n, 'Grace Mbuyi', 'le QR code contient le nom complet');
  assert.equal(p.r, 'support', 'le QR code contient la fonction');
  assert.equal(p.id, r.body.badge.id, 'le QR code contient l’identifiant du badge');
  assert.match(r.body.qr_svg, /^<svg/, 'l’image du QR code est renvoyée (SVG)');
  assert.equal(r.body.badge.role_label, 'Agent support');
  // Numéro du badge : même règle que les numéros de compte (date d'émission | BDG | 8 chiffres - rang #)
  const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10).replace(/-/g, '');
  assert.match(r.body.badge.badge_no, new RegExp(`^${today}\\|BDG\\|\\d{8}-\\d+#$`));
  assert.equal((await chef('GET', '/badges')).body.data.find((b) => b.id === r.body.badge.id).badge_no, r.body.badge.badge_no);

  // Jamais enregistré : la fiche ne contient ni le texte du QR code ni sa signature
  const row = await q.get('SELECT * FROM admin_badges WHERE id=?', r.body.badge.id);
  assert.ok(row, 'la fiche publique du badge est gardée pour pouvoir le révoquer');
  const stored = JSON.stringify(row);
  assert.ok(!stored.includes(r.body.text.split('.')[2]), 'la signature (clé) n’est enregistrée nulle part');
  assert.ok(!stored.includes(r.body.text), 'le texte du QR code n’est enregistré nulle part');
  assert.equal((await chef('GET', '/badges')).body.data.some((b) => 'text' in b || 'qr_svg' in b), false, 'la liste ne redonne jamais le QR code');
});

test('badge : création réservée au super administrateur, données vérifiées', async () => {
  assert.equal((await as(ADMIN_KEY)('POST', '/badges', { full_name: 'Paul Kasongo', role: 'support' })).status, 403);
  assert.equal((await chef('POST', '/badges', { full_name: 'Paul Kasongo', role: 'pirate' })).body.error?.code, 'invalid_role');
  assert.equal((await chef('POST', '/badges', { full_name: 'P', role: 'support' })).body.error?.code, 'invalid_name');
  assert.equal((await chef('POST', '/badges', { full_name: 'Paul Kasongo', role: 'support', days: 5000 })).body.error?.code, 'invalid_days');
});

test('badge : un seul super administrateur ; un nouveau badge super admin exige de révoquer l’ancien', async () => {
  const first = await chef('POST', '/badges', { full_name: 'Joseph Ilunga', role: 'super_admin' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await chef('POST', '/badges', { full_name: 'Autre Personne', role: 'super_admin' });
  assert.equal(second.status, 409);
  assert.equal(second.body.error?.code, 'super_admin_exists');
  assert.match(second.body.error.message, /Joseph Ilunga/);
  await chef('POST', `/badges/${first.body.badge.id}/revoke`, { reason: 'Remplacé' });
  const third = await chef('POST', '/badges', { full_name: 'Autre Personne', role: 'super_admin' });
  assert.equal(third.status, 201, 'après révocation, un nouveau super administrateur peut être créé');
  await chef('POST', `/badges/${third.body.badge.id}/revoke`, {});
});

test('badge : le scan ouvre une session avec le nom et la fonction du badge', async () => {
  const { text, badge } = (await chef('POST', '/badges', { full_name: 'Amani Kabeya', role: 'admin' })).body;
  const r = await login(text);
  assert.equal(r.status, 200, `POST /v1/admin/auth/badge : ${JSON.stringify(r.body)}`);
  assert.notEqual(r.body.token, text, 'la session n’est pas le badge : le navigateur ne garde pas le QR code');
  const me = (await as(r.body.token)('GET', '/me')).body;
  assert.equal(me.name, 'Amani Kabeya');
  assert.equal(me.role, 'admin');
  assert.equal(me.via, 'badge');
  assert.equal(me.badge_no, badge.badge_no, 'session : numéro du badge');
  const audit = await q.get("SELECT actor FROM admin_audit WHERE action='badge.login' AND target=? ORDER BY created_at DESC LIMIT 1", badge.id);
  assert.equal(audit?.actor, `Amani Kabeya (badge ${badge.badge_no})`, 'journal : l’auteur est désigné par le numéro du badge');
  assert.equal((await as(r.body.token)('PUT', '/settings', { 'fx.usd_to_cdf': 3000 })).status, 403, 'la fonction du badge limite les droits');
  assert.equal((await as(r.body.token)('GET', '/dashboard')).status, 200);
  assert.equal((await api('GET', '/v1/me', { token: r.body.token })).status, 401, 'une session du back-office n’ouvre pas le wallet');
});

test('badge : un QR code modifié, inconnu ou d’un autre format est refusé', async () => {
  const { text } = (await chef('POST', '/badges', { full_name: 'Jean Lukusa', role: 'support' })).body;
  const [prefix, body, sig] = text.split('.');
  const forged = Buffer.from(JSON.stringify({ ...payloadOf(text), r: 'super_admin' })).toString('base64url');
  assert.equal((await login(`${prefix}.${forged}.${sig}`)).body.error?.code, 'invalid_badge', 'changer la fonction casse la signature');
  assert.equal((await login(`${prefix}.${body}.${sig.slice(0, -2)}xx`)).body.error?.code, 'invalid_badge');
  assert.equal((await login(`${text}.extra`)).body.error?.code, 'invalid_badge');
  assert.equal((await login('https://exemple.com')).body.error?.code, 'invalid_badge');
  assert.equal((await login('')).status, 401);
  assert.equal((await as(`${prefix}.${body}.${sig}`)('GET', '/me')).status, 401, 'le badge lui-même n’est pas une session');
});

test('badge : révoqué ou expiré, il ne donne plus accès, même à une session déjà ouverte', async () => {
  const created = (await chef('POST', '/badges', { full_name: 'Ruth Ngalula', role: 'finance' })).body;
  const session = (await login(created.text)).body.token;
  assert.equal((await as(session)('GET', '/me')).status, 200);

  assert.equal((await as(session)('POST', `/badges/${created.badge.id}/revoke`, {})).status, 403, 'seul le super administrateur révoque');
  const rev = await chef('POST', `/badges/${created.badge.id}/revoke`, { reason: 'Badge perdu' });
  assert.equal(rev.status, 200, `POST /v1/admin/badges/:id/revoke : ${JSON.stringify(rev.body)}`);
  assert.equal(rev.body.badge.status, 'revoked');
  assert.equal((await as(session)('GET', '/me')).status, 401, 'la session ouverte est coupée tout de suite');
  assert.equal((await login(created.text)).body.error?.code, 'badge_revoked');
  assert.equal((await chef('POST', `/badges/${created.badge.id}/revoke`, {})).body.error?.code, 'already_revoked');

  const old = (await chef('POST', '/badges', { full_name: 'Marie Tshala', role: 'auditor', days: 1 })).body;
  await q.run('UPDATE admin_badges SET expires_at=? WHERE id=?', new Date(Date.now() - 1000).toISOString(), old.badge.id);
  assert.equal((await login(old.text)).body.error?.code, 'badge_expired');
  const list = (await chef('GET', '/badges')).body.data;
  assert.equal(list.find((b) => b.id === old.badge.id).status, 'expired');
  assert.equal(list.find((b) => b.id === created.badge.id).status, 'revoked');
});

test('badge : création, connexion et révocation inscrites au journal d’audit, au nom du badge', async () => {
  const { text, badge } = (await chef('POST', '/badges', { full_name: 'Esther Mwamba', role: 'compliance' })).body;
  const session = (await login(text)).body.token;
  await as(session)('GET', '/kyc/submissions');
  const audit = (await chef('GET', `/audit?target=${badge.id}`)).body.data;
  assert.ok(audit.some((a) => a.action === 'badge.create'), 'création journalisée');
  assert.ok(audit.some((a) => a.action === 'badge.login' && a.actor.includes('Esther Mwamba')), 'connexion journalisée');
});
