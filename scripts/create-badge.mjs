// Crée un badge d'accès au back-office (QR code signé) et l'affiche dans le terminal, une seule fois.
// Sert surtout au tout premier super administrateur ; les suivants se créent dans le back-office (rubrique Badges).
// Usage : npm run admin:badge -- --name "Prénom Nom" [--role super_admin] [--days 365]
// Sur Easypanel : console du service web, puis la même commande. Scannez le QR code affiché avec la page /admin
// (ou faites-en une capture d'écran et importez-la).
import QRCode from 'qrcode';
import { issueBadge } from '../src/badges.js';
import { config } from '../src/config.js';
import { closeDb, openDb } from '../src/db.js';
import { ROLES } from '../src/staff.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
if (!args.name) {
  console.error('Usage : npm run admin:badge -- --name "Prénom Nom" [--role super_admin] [--days 365]');
  console.error(`Fonctions : ${Object.entries(ROLES).map(([id, r]) => `${id} (${r.label})`).join(', ')}`);
  process.exit(1);
}
await openDb(config.db.url ? { url: config.db.url } : { dataDir: config.db.pgliteDir });
try {
  const { badge, text } = await issueBadge({ full_name: args.name, role: args.role || 'super_admin', days: Number(args.days || 365), issued_by: 'console', roles: ROLES });
  console.log(`\nBadge créé : ${badge.full_name} — ${ROLES[badge.role].label} — valable jusqu'au ${badge.expires_at.slice(0, 10)} (n° ${badge.badge_no})`);
  console.log(await QRCode.toString(text, { type: 'terminal', small: true, errorCorrectionLevel: 'M' }));
  console.log(`Connexion : ${config.baseUrl}/admin → « Scanner mon badge ». Ce QR code n'est enregistré nulle part : faites-en une capture maintenant.\n`);
} catch (e) {
  console.error(`Échec : ${e.message}`);
  process.exitCode = 1;
} finally {
  await closeDb();
}
