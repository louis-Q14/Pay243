// =====================================================================
//  Badges d'accès au back-office (QR code signé)
// =====================================================================
// Le QR code contient : identifiant du badge, nom complet, fonction (rôle) et expiration, scellés par une
// signature HMAC (la « clé »). Le serveur ne garde que la fiche publique du badge (identifiant, nom, fonction,
// dates, révocation) pour pouvoir le révoquer : jamais la signature, donc jamais de quoi refaire le QR code.
import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { config } from './config.js';
import { q } from './db.js';
import { HttpError, newId, safeEqual } from './util.js';
import { nextAccountNo } from './services/accountNumbers.js';

export const BADGE_PREFIX = 'P243B1';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

/** Texte du QR code : P243B1.<données>.<signature>. */
function signBadge(card) {
  const body = b64({ v: 1, id: card.id, n: card.full_name, r: card.role, iat: card.iat, exp: card.exp });
  return `${BADGE_PREFIX}.${body}.${hmac(config.admin.badgeSecret, `${BADGE_PREFIX}.${body}`)}`;
}

/** Crée un badge. Le texte du QR code et son image ne sont renvoyés qu'une fois et ne sont enregistrés nulle part. */
export async function issueBadge({ full_name, role, days = 365, issued_by, roles }) {
  const name = String(full_name || '').trim().replace(/\s+/g, ' ');
  if (name.length < 3 || name.length > 80) throw new HttpError(400, 'invalid_name', 'Nom complet requis (3 à 80 caractères).');
  if (!roles[role]) throw new HttpError(400, 'invalid_role', `Fonction inconnue. Fonctions : ${Object.keys(roles).join(', ')}.`);
  const d = Number(days);
  if (!Number.isInteger(d) || d < 1 || d > 730) throw new HttpError(400, 'invalid_days', 'Durée de validité : 1 à 730 jours.');
  if (role === 'super_admin') {
    // Un seul super administrateur : un nouveau badge super admin exige de révoquer (ou laisser expirer) l'actuel.
    const current = await q.get('SELECT full_name FROM admin_badges WHERE role=? AND revoked_at IS NULL AND expires_at > ?', 'super_admin', new Date().toISOString());
    if (current) throw new HttpError(409, 'super_admin_exists', `Il ne peut y avoir qu'un seul super administrateur (${current.full_name}). Révoquez d'abord son badge.`);
  }
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + d * 86400;
  const card = { id: newId('bdg'), badge_no: await nextAccountNo('badge', new Date(iat * 1000)), full_name: name, role, issued_at: new Date(iat * 1000).toISOString(), expires_at: new Date(exp * 1000).toISOString(), issued_by: issued_by || null };
  await q.run('INSERT INTO admin_badges (id, badge_no, full_name, role, issued_at, expires_at, issued_by) VALUES (?,?,?,?,?,?,?)',
    card.id, card.badge_no, card.full_name, card.role, card.issued_at, card.expires_at, card.issued_by);
  const text = signBadge({ ...card, iat, exp });
  const qr_svg = await QRCode.toString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
  return { badge: card, text, qr_svg };
}

const unb64 = (s) => { try { return JSON.parse(Buffer.from(s, 'base64url').toString()); } catch { return null; } };
const invalidBadge = () => new HttpError(401, 'invalid_badge', 'Ce QR code n’est pas un badge Pay243 valide.');
const expiredBadge = () => new HttpError(401, 'badge_expired', 'Ce badge a expiré. Demandez-en un nouveau au super administrateur.');

/** Fiche active : existe, non révoquée, non expirée. */
async function activeCard(id) {
  const card = await q.get('SELECT * FROM admin_badges WHERE id=?', id);
  if (!card) throw invalidBadge();
  if (card.revoked_at) throw new HttpError(401, 'badge_revoked', 'Ce badge a été révoqué. Demandez-en un nouveau au super administrateur.');
  if (Date.parse(card.expires_at) <= Date.now()) throw expiredBadge();
  return card;
}

/** Badge scanné -> fiche active. La signature et les données du QR code doivent correspondre à la fiche. */
export async function checkBadge(text) {
  const [prefix, body, sig, extra] = String(text || '').trim().split('.');
  if (prefix !== BADGE_PREFIX || !body || !sig || extra !== undefined) throw invalidBadge();
  if (!safeEqual(sig, hmac(config.admin.badgeSecret, `${prefix}.${body}`))) throw invalidBadge();
  const p = unb64(body);
  if (!p || p.v !== 1 || typeof p.id !== 'string') throw invalidBadge();
  if (!(p.exp * 1000 > Date.now())) throw expiredBadge();
  const card = await activeCard(p.id);
  if (card.full_name !== p.n || card.role !== p.r) throw invalidBadge();
  return card;
}

// ---------- Session ouverte par un badge : 8 h au plus, jamais au-delà de l'expiration du badge ----------
const SESSION_HOURS = 8;
const sessionSecret = () => `${config.jwtSecret}:admin-badge-session`;

export function signSession(card) {
  const t = Math.floor(Date.now() / 1000);
  const exp = Math.min(t + SESSION_HOURS * 3600, Math.floor(Date.parse(card.expires_at) / 1000));
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ sub: card.id, typ: 'admin_badge', iat: t, exp });
  return { token: `${head}.${body}.${hmac(sessionSecret(), `${head}.${body}`)}`, expires_at: new Date(exp * 1000).toISOString() };
}

/** Session -> fiche du badge, revérifiée à chaque requête : une révocation coupe l'accès tout de suite. */
export async function checkSession(token) {
  const [h, b, s, extra] = String(token).split('.');
  if (!h || !b || !s || extra !== undefined || !safeEqual(s, hmac(sessionSecret(), `${h}.${b}`))) return null;
  const p = unb64(b);
  if (!p || p.typ !== 'admin_badge' || typeof p.sub !== 'string' || !(p.exp >= Date.now() / 1000)) return null;
  return activeCard(p.sub).catch(() => null);
}

export async function revokeBadge(id, by) {
  const card = await q.get('SELECT * FROM admin_badges WHERE id=?', id);
  if (!card) throw new HttpError(404, 'badge_not_found', 'Badge introuvable.');
  if (card.revoked_at) throw new HttpError(409, 'already_revoked', 'Ce badge est déjà révoqué.');
  await q.run('UPDATE admin_badges SET revoked_at=?, revoked_by=? WHERE id=?', new Date().toISOString(), by || null, id);
  return q.get('SELECT * FROM admin_badges WHERE id=?', id);
}

export const listBadges = () => q.all('SELECT * FROM admin_badges ORDER BY issued_at DESC');

export const badgeStatus = (card) => (card.revoked_at ? 'revoked' : Date.parse(card.expires_at) <= Date.now() ? 'expired' : 'active');
