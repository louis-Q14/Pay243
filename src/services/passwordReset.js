import crypto from 'node:crypto';
import { q, tx } from '../db.js';
import { HttpError, newId, now, sha256 } from '../util.js';
import { appUrl, notifyUser } from './notify.js';

/**
 * Lien de réinitialisation du mot de passe, demandé par l'équipe Pay243 depuis le back-office.
 * Le lien part uniquement à l'adresse email du titulaire : il n'est jamais renvoyé au back-office, ni journalisé.
 * Seule l'empreinte SHA-256 du jeton est enregistrée. Lien valable 1 heure, à usage unique ;
 * un nouveau lien annule le précédent. Le titulaire répond aussi à ses questions de sécurité (5 essais).
 */
export const RESET_LINK_TTL_MS = 60 * 60_000;
export const RESET_LINK_MAX_ATTEMPTS = 5;
const MIN_INTERVAL_MS = 60_000;

const invalid = () => new HttpError(400, 'invalid_reset_link', 'Ce lien de réinitialisation n’est plus valable (expiré, déjà utilisé ou remplacé). Demandez-en un nouveau.');

export async function sendResetLink(user, { createdBy } = {}) {
  const last = await q.get('SELECT created_at FROM password_reset_links WHERE user_id=? ORDER BY created_at DESC LIMIT 1', user.id);
  if (last && Date.now() - Date.parse(last.created_at) < MIN_INTERVAL_MS) {
    throw new HttpError(429, 'reset_link_too_soon', 'Un lien vient déjà d’être envoyé à ce client : patientez une minute avant d’en renvoyer un.');
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const createdAt = now();
  const expiresAt = new Date(Date.now() + RESET_LINK_TTL_MS).toISOString();
  await tx(async () => {
    await q.run('UPDATE password_reset_links SET revoked_at=? WHERE user_id=? AND used_at IS NULL AND revoked_at IS NULL', createdAt, user.id);
    await q.run('INSERT INTO password_reset_links (id, user_id, token_hash, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)',
      newId('prl'), user.id, sha256(token), createdBy || null, createdAt, expiresAt);
  });
  // Jeton dans le fragment (#) : il n'est envoyé à aucun serveur ni dans l'en-tête Referer.
  const url = appUrl(`/app#reset=${token}`);
  notifyUser(user, 'security', 'Réinitialisez votre mot de passe Pay243', 'Le support Pay243 a lancé la réinitialisation du mot de passe de votre compte.', {
    to: user.email,
    title: 'Choisissez un nouveau mot de passe',
    paragraphs: [
      'À votre demande ou pour sécuriser votre compte, le support Pay243 a lancé la réinitialisation de votre mot de passe. Toutes vos sessions ont été fermées.',
      'Ouvrez le lien ci-dessous pour choisir un nouveau mot de passe. Il est valable 1 heure et ne fonctionne qu’une seule fois. Vos questions de sécurité vous seront demandées.',
      'Personne chez Pay243 ne vous demandera ce lien ni votre mot de passe : ne le transmettez à personne.',
    ],
    cta: { label: 'Choisir un nouveau mot de passe', url },
  });
  return { expires_at: expiresAt };
}

/** Lien valable (non expiré, non utilisé, non remplacé, essais restants) et compte actif ; sinon 400 invalid_reset_link. */
export async function resetLinkOf(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(token)) throw invalid();
  const link = await q.get('SELECT * FROM password_reset_links WHERE token_hash=?', sha256(token));
  if (!link || link.used_at || link.revoked_at || Date.parse(link.expires_at) <= Date.now() || link.attempts >= RESET_LINK_MAX_ATTEMPTS) throw invalid();
  const user = await q.get("SELECT * FROM users WHERE id=? AND status='active'", link.user_id);
  if (!user) throw invalid();
  return { link, user };
}

/** Mauvaises réponses de sécurité : un essai de moins. Renvoie le nombre d'essais restants. */
export async function burnResetAttempt(link) {
  const row = await q.get('UPDATE password_reset_links SET attempts = attempts + 1 WHERE id=? RETURNING attempts', link.id);
  return Math.max(0, RESET_LINK_MAX_ATTEMPTS - Number(row.attempts));
}

/** Consomme le lien (une seule fois, même en cas de deux envois simultanés). */
export async function consumeResetLink(link) {
  const row = await q.get('UPDATE password_reset_links SET used_at=? WHERE id=? AND used_at IS NULL AND revoked_at IS NULL RETURNING id', now(), link.id);
  if (!row) throw invalid();
}
