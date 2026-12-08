// =====================================================================
//  Back-office Pay243 : rôles, permissions, authentification (badge QR code ou clé ADMIN_KEYS)
// =====================================================================
import { checkSession } from './badges.js';
import { config } from './config.js';
import { HttpError, safeEqual, sha256 } from './util.js';

/** Rôles, du plus élevé au plus bas. Chaque clé ADMIN_KEYS porte un rôle (super_admin par défaut). */
export const ROLES = {
  super_admin: { label: 'Super administrateur', rank: 100, description: 'Accès total : paramètres de la plateforme et toutes les opérations.' },
  admin: { label: 'Administrateur', rank: 80, description: 'Toutes les opérations, sauf les paramètres de la plateforme.' },
  compliance: { label: 'Conformité', rank: 50, description: "Vérification d'identité (KYC), consultation des comptes." },
  finance: { label: 'Finance', rank: 50, description: 'Rapprochement, cantonnement, transactions et marchands.' },
  support: { label: 'Agent support', rank: 40, description: 'Réponse aux demandes des utilisateurs, consultation des comptes et transactions, déblocage du PIN, déconnexion des sessions.' },
  auditor: { label: 'Auditeur', rank: 30, description: 'Lecture seule de toute la plateforme et du journal.' },
};

const ALL = Object.keys(ROLES);
/** Permission -> rôles autorisés. Le super administrateur a toujours toutes les permissions. */
export const PERMISSIONS = {
  'dashboard.view': ALL,
  'users.view': ALL,
  'users.support': ['admin', 'support'], // débloquer le PIN, déconnecter les sessions
  'users.suspend': ['admin'], // suspendre / réactiver un compte
  'users.kyc_override': ['admin'], // changer le niveau KYC sans demande
  'users.delete': ['admin'], // supprimer un compte : fermeture et effacement des données personnelles
  'users.edit': ['admin'], // corriger nom, email, téléphone, identifiant @
  'users.notes': ['admin', 'support', 'compliance', 'finance'], // notes internes sur un compte
  'transactions.view': ['admin', 'finance', 'support', 'auditor', 'compliance'],
  'commissions.view': ['admin', 'finance', 'auditor'], // revenus de Pay243 (frais encaissés)
  'merchants.view': ['admin', 'finance', 'support', 'auditor', 'compliance'],
  'merchants.manage': ['admin'], // suspendre un marchand, révoquer ses clés
  'kyc.view': ['admin', 'compliance', 'auditor'],
  'kyc.review': ['admin', 'compliance'],
  'recon.view': ['admin', 'finance', 'auditor'],
  'recon.manage': ['admin', 'finance'],
  'support.view': ['admin', 'support', 'compliance', 'finance', 'auditor'], // lire les demandes des utilisateurs
  'support.reply': ['admin', 'support', 'compliance', 'finance'], // répondre, attribuer, clore
  'audit.view': ['admin', 'auditor'],
  'settings.view': ['admin', 'finance', 'auditor'],
  'settings.manage': [], // super administrateur uniquement
  'badges.manage': [], // créer et révoquer les badges d'accès : super administrateur uniquement
  'protection.manage': ['admin'], // activer / désactiver la Protection des achats (et le super administrateur)
};

export const permissionsOf = (role) => Object.keys(PERMISSIONS).filter((p) => role === 'super_admin' || PERMISSIONS[p].includes(role));
export const hasPermission = (role, perm) => role === 'super_admin' || !!PERMISSIONS[perm]?.includes(role);

const bearer = (req) => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : null; };

/**
 * Authentifie le back-office : session ouverte en scannant un badge QR code (page de connexion), ou clé ADMIN_KEYS
 * (« nom:clé[:rôle] ») réservée aux scripts et à l'accès de secours. Il n'y a ni comptes ni mots de passe.
 * req.admin = { id: null, name, email: null, role, permissions, via: 'badge' | 'key', badge_id? }.
 */
export async function requireStaff(req, _res, next) {
  if (req.admin) return next();
  const token = bearer(req);
  if (!token) throw new HttpError(401, 'unauthorized', 'Scannez votre badge pour vous connecter.');
  if (!token.startsWith('adm_') && token.includes('.')) {
    const card = await checkSession(token);
    if (!card) throw new HttpError(401, 'unauthorized', 'Session expirée ou badge révoqué. Scannez à nouveau votre badge.');
    const role = ROLES[card.role] ? card.role : 'auditor';
    req.admin = { id: null, name: card.full_name, email: null, role, permissions: permissionsOf(role), via: 'badge', badge_id: card.id, badge_no: card.badge_no || null };
    return next();
  }
  const digest = sha256(token);
  const agent = config.admin.keys.find((a) => safeEqual(sha256(a.key), digest));
  if (!agent) throw new HttpError(401, 'invalid_admin_key', 'Clé back-office invalide.');
  const role = ROLES[agent.role] ? agent.role : 'super_admin';
  req.admin = { id: null, name: agent.name, email: null, role, permissions: permissionsOf(role), via: 'key' };
  next();
}

/** Middleware : exige une permission (après requireStaff). */
export const can = (perm) => (req, _res, next) => {
  if (!req.admin) throw new HttpError(401, 'unauthorized', 'Connexion au back-office requise.');
  if (!hasPermission(req.admin.role, perm)) {
    throw new HttpError(403, 'forbidden', `Votre rôle (${ROLES[req.admin.role]?.label || req.admin.role}) ne permet pas cette action.`);
  }
  next();
};

/** Libellé de l'auteur dans le journal d'audit. */
export const actorLabel = (admin) => (admin.via === 'badge' ? `${admin.name} (badge ${admin.badge_no || admin.badge_id})` : admin.email ? `${admin.name} <${admin.email}>` : `${admin.name} (clé)`);
