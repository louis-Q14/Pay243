// Back-office, Vérification d'identité : le document RCCM d'un compte entreprise est contrôlé
// au même endroit que la pièce d'identité et le selfie de son titulaire.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import pathMod from 'node:path';

process.env.RATE_LIMIT_AUTH = '1000';
process.env.RATE_LIMIT_OTP = '1000';
process.env.KYC_STORAGE_DIR = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'kw-kyc-rccm-'));
const ADMIN_KEY = 'adm_test_kycrccm_0123456789abcd';
process.env.ADMIN_KEYS = `kyc:${ADMIN_KEY}`;

const { openDb, closeDb } = await import('../src/db.js');
const { createApp } = await import('../src/app.js');

let server; let base;
before(async () => { await openDb({}); server = createApp().listen(0); base = `http://127.0.0.1:${server.address().port}`; });
after(async () => { server.close(); await closeDb(); fs.rmSync(process.env.KYC_STORAGE_DIR, { recursive: true, force: true }); });

async function api(method, path, { token, body } = {}) {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
}
const admin = (method, path) => api(method, `/v1/admin${path}`, { token: ADMIN_KEY });
const adminFile = (path) => fetch(`${base}/v1/admin${path}`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` } });

let seq = 0;
async function register(body, rccm) {
  seq += 1;
  const email = `${body.full_name.toLowerCase().replace(/[^a-z]+/g, '.')}${seq}@test.cd`;
  if (body.account_type === 'business') {
    body.business = { rccm: `CD/KNG/RCCM/25-B-7${String(seq).padStart(4, '0')}`, address: '12, avenue du Commerce, Gombe', city: 'Kinshasa', phone: '0812345678', email: `contact${seq}@entreprise.cd`, fax: '0812345679', website: 'www.entreprise.cd' };
  }
  const otp = await api('POST', '/v1/auth/otp', { body: { email, purpose: 'register' } });
  const security_questions = [['birth_city', 'Goma'], ['first_school', 'Lycée Wima'], ['mother_maiden', 'Mbuyi']].map(([question, answer]) => ({ question, answer, answer_confirm: answer }));
  const emergency_contact = { full_name: 'Contact Urgence', address: '1, avenue de la Paix, Kinshasa', phone: `08970002${String(seq).padStart(2, '0')}`, email: `urgence${seq}@proche.cd`, relation: 'Parent' };
  const r = await api('POST', '/v1/auth/register', { body: { account_type: 'personal', phone: `08960002${String(seq).padStart(2, '0')}`, security_questions, emergency_contact, password: 'motdepasse7', pin: '7391', ...body, email, otp_code: otp.body.sandbox_code } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  if (rccm) {
    const up = await fetch(`${base}/v1/me/business-document`, { method: 'POST', headers: { Authorization: `Bearer ${r.body.token}`, 'Content-Type': rccm.type }, body: rccm.data });
    assert.equal(up.status, 201, 'document RCCM envoyé');
  }
  return r.body;
}

const fakeJpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(20_000)]);
async function submitKyc(token, number) {
  const files = {};
  for (const kind of ['id_front', 'id_back', 'selfie']) {
    const r = await fetch(`${base}/v1/kyc/files/${kind}`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${token}` }, body: fakeJpeg() });
    assert.equal(r.status, 201);
    files[kind] = (await r.json()).id;
  }
  const s = await api('POST', '/v1/kyc/submissions', { token, body: { document_type: 'passport', document_number: number, date_of_birth: '1984-01-10', files } });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  return s.body.id;
}

const PDF = Buffer.from('%PDF-1.4\n% RCCM Groupe Lukeni\n%%EOF\n');

test('KYC entreprise : le document RCCM est présenté avec les pièces du titulaire', async () => {
  const biz = await register({ account_type: 'business', business_name: 'Groupe Lukeni', full_name: 'Paul Lukeni' }, { type: 'application/pdf', data: PDF });
  const id = await submitKyc(biz.token, 'OP1375051');
  const v = await admin('GET', `/kyc/submissions/${id}`);
  assert.equal(v.status, 200);
  assert.equal(v.body.business_document?.mime, 'application/pdf', 'GET /v1/admin/kyc/submissions/:id (src/services/kyc.js adminView) donne le document RCCM');
  assert.equal(v.body.business_document.size, PDF.length);

  const f = await adminFile(`/kyc/submissions/${id}/business-document`);
  assert.equal(f.status, 200);
  assert.equal(f.headers.get('content-type'), 'application/pdf');
  assert.match(f.headers.get('cache-control'), /no-store/);
  assert.deepEqual(Buffer.from(await f.arrayBuffer()), PDF, 'le document est déchiffré à l’identique');

  assert.equal((await fetch(`${base}/v1/admin/kyc/submissions/${id}/business-document`)).status, 401, 'réservé à l’équipe');
});

test('KYC : rien pour un particulier, « non envoyé » pour une entreprise sans document', async () => {
  const p = await register({ full_name: 'Esther Kalala' });
  const pid = await submitKyc(p.token, 'OP2000001');
  assert.equal((await admin('GET', `/kyc/submissions/${pid}`)).body.business_document, null);
  assert.equal((await adminFile(`/kyc/submissions/${pid}/business-document`)).status, 404);

  const b = await register({ account_type: 'business', business_name: 'Atelier Nsele', full_name: 'Joseph Nsele' });
  const bid = await submitKyc(b.token, 'OP2000002');
  assert.equal((await admin('GET', `/kyc/submissions/${bid}`)).body.business_document, null);
  const r = await adminFile(`/kyc/submissions/${bid}/business-document`);
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, 'document_not_found');
});
