/**
 * Migrations PostgreSQL, appliquées dans l'ordre au démarrage (table schema_migrations).
 * Ne modifiez jamais une migration déjà déployée : ajoutez-en une nouvelle.
 *
 * Conventions : montants en BIGINT (unités mineures), horodatages en TEXT ISO 8601 UTC
 * (comparables lexicographiquement), identifiants préfixés générés par l'application.
 */
export const MIGRATIONS = [
  {
    version: 1,
    name: 'schema initial',
    sql: `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  phone TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT,
  password_hash TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  pin_failures INTEGER NOT NULL DEFAULT 0,
  kyc_level INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

-- Un wallet par (propriétaire, devise). owner_type : user | merchant | system
CREATE TABLE wallets (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  balance BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (owner_type, owner_id, currency),
  -- Filet de sécurité : seuls les comptes techniques peuvent être négatifs.
  CHECK (owner_type = 'system' OR balance >= 0)
);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  amount BIGINT NOT NULL,
  fee BIGINT NOT NULL DEFAULT 0,
  currency TEXT NOT NULL,
  from_wallet TEXT,
  to_wallet TEXT,
  merchant_id TEXT,
  payment_id TEXT,
  method TEXT,
  operator TEXT,
  phone TEXT,
  provider TEXT,
  provider_ref TEXT,
  failure_reason TEXT,
  description TEXT,
  metadata TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_txn_from ON transactions (from_wallet, created_at);
CREATE INDEX idx_txn_to ON transactions (to_wallet, created_at);
CREATE INDEX idx_txn_provider_ref ON transactions (provider_ref);
CREATE INDEX idx_txn_payment ON transactions (payment_id);
CREATE INDEX idx_txn_pending ON transactions (status, created_at) WHERE status = 'pending';
CREATE INDEX idx_txn_operator_day ON transactions (operator, created_at);

-- Grand livre en partie double : la somme des écritures d'une devise vaut toujours 0.
CREATE TABLE ledger_entries (
  id BIGSERIAL PRIMARY KEY,
  txn_id TEXT NOT NULL,
  wallet_id TEXT NOT NULL,
  amount BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_ledger_wallet ON ledger_entries (wallet_id);
CREATE INDEX idx_ledger_txn ON ledger_entries (txn_id);

CREATE TABLE cards (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_token TEXT NOT NULL,
  brand TEXT NOT NULL,
  last4 TEXT NOT NULL,
  exp_month INTEGER NOT NULL,
  exp_year INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_cards_user ON cards (user_id);

CREATE TABLE merchants (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  webhook_url TEXT,
  webhook_secret TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  prefix TEXT UNIQUE NOT NULL,
  key_hash TEXT NOT NULL,
  last4 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  livemode INTEGER NOT NULL DEFAULT 0,
  amount BIGINT NOT NULL,
  currency TEXT NOT NULL,
  description TEXT,
  reference TEXT,
  status TEXT NOT NULL,
  fee BIGINT NOT NULL DEFAULT 0,
  refunded_amount BIGINT NOT NULL DEFAULT 0,
  method TEXT,
  customer_user_id TEXT,
  payer_phone TEXT,
  payer_operator TEXT,
  card_token TEXT,
  txn_id TEXT,
  return_url TEXT,
  cancel_url TEXT,
  metadata TEXT,
  last_error TEXT,
  expires_at TEXT NOT NULL,
  paid_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (refunded_amount >= 0 AND refunded_amount <= amount)
);
CREATE INDEX idx_payments_merchant ON payments (merchant_id, created_at);

CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  delivered_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_webhooks_due ON webhook_events (next_attempt_at) WHERE delivered_at IS NULL;
CREATE INDEX idx_webhooks_merchant ON webhook_events (merchant_id, created_at);

-- status_code = 0 : requête en cours de traitement (verrou partagé entre instances)
CREATE TABLE idempotency_keys (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, key)
);

CREATE TABLE otp_codes (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_otp_phone ON otp_codes (phone, purpose, created_at);

CREATE TABLE trusted_devices (
  user_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (user_id, device_hash)
);

CREATE TABLE kyc_files (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  submission_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_kyc_files_user ON kyc_files (user_id, created_at);
CREATE INDEX idx_kyc_files_sub ON kyc_files (submission_id);
CREATE INDEX idx_kyc_files_sha ON kyc_files (sha256);

CREATE TABLE kyc_submissions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  level INTEGER NOT NULL,
  status TEXT NOT NULL,
  document_type TEXT NOT NULL,
  document_number TEXT NOT NULL,
  date_of_birth TEXT NOT NULL,
  reviewer TEXT,
  review_note TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_kyc_sub_status ON kyc_submissions (status, created_at);
CREATE INDEX idx_kyc_sub_doc ON kyc_submissions (document_type, document_number);
-- Une seule demande en cours par utilisateur, garanti par la base (plusieurs instances).
CREATE UNIQUE INDEX uq_kyc_pending ON kyc_submissions (user_id) WHERE status = 'pending';

CREATE TABLE recon_runs (
  id TEXT PRIMARY KEY,
  operator TEXT NOT NULL,
  business_date TEXT NOT NULL,
  status TEXT NOT NULL,
  rows INTEGER NOT NULL,
  matched INTEGER NOT NULL,
  exceptions INTEGER NOT NULL,
  summary TEXT NOT NULL,
  imported_by TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_recon_run_completed ON recon_runs (operator, business_date) WHERE status = 'completed';

CREATE TABLE recon_exceptions (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  kind TEXT NOT NULL,
  txn_id TEXT,
  operator TEXT,
  provider_ref TEXT,
  amount BIGINT,
  currency TEXT,
  details TEXT,
  status TEXT NOT NULL,
  resolution TEXT,
  resolved_by TEXT,
  resolution_note TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_recon_exc ON recon_exceptions (status, created_at);
CREATE INDEX idx_recon_exc_run ON recon_exceptions (run_id);
-- Pas deux alertes ouvertes du même type sur la même transaction.
CREATE UNIQUE INDEX uq_recon_exc_open ON recon_exceptions (txn_id, kind) WHERE status = 'open' AND txn_id IS NOT NULL;

CREATE TABLE admin_audit (
  id BIGSERIAL PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  details TEXT,
  ip TEXT,
  created_at TEXT NOT NULL
);

-- Limitation de débit partagée entre instances (fenêtre fixe).
CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window_start BIGINT NOT NULL,
  hits INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (key, window_start)
);

-- Baux des tâches de fond : une seule instance exécute une tâche donnée à la fois.
CREATE TABLE job_locks (
  name TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  locked_until TEXT NOT NULL
);
`,
  },
  {
    version: 2,
    name: 'inscription par email et type de compte',
    sql: `
-- L'email devient l'identifiant principal ; le téléphone (Mobile Money) devient facultatif.
ALTER TABLE users ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE users ADD COLUMN account_type TEXT NOT NULL DEFAULT 'personal';
ALTER TABLE users ADD COLUMN email_verified_at TEXT;
ALTER TABLE users ADD CONSTRAINT users_account_type_check CHECK (account_type IN ('personal', 'business'));
ALTER TABLE users ADD CONSTRAINT users_identifier_check CHECK (email IS NOT NULL OR phone IS NOT NULL);
UPDATE users SET email = lower(email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX uq_users_email ON users (email) WHERE email IS NOT NULL;

-- Les codes à usage unique partent par SMS ou par email : la colonne désigne la destination.
ALTER TABLE otp_codes RENAME COLUMN phone TO destination;
ALTER TABLE otp_codes ADD COLUMN channel TEXT NOT NULL DEFAULT 'sms';
`,
  },
  {
    version: 3,
    name: 'paramètres du compte',
    sql: `
-- Profil : identifiant public (@pseudo), photo, fuseau horaire, nationalité, préférences.
ALTER TABLE users ADD COLUMN handle TEXT;
ALTER TABLE users ADD COLUMN avatar TEXT;               -- image JPEG/PNG/WebP en data URL (256 px, compressée côté navigateur)
ALTER TABLE users ADD COLUMN timezone TEXT NOT NULL DEFAULT 'Africa/Kinshasa';
ALTER TABLE users ADD COLUMN nationality TEXT NOT NULL DEFAULT 'CD';
ALTER TABLE users ADD COLUMN notification_prefs TEXT;   -- JSON
ALTER TABLE users ADD COLUMN phone_verified_at TEXT;
ALTER TABLE users ADD COLUMN sessions_valid_after BIGINT NOT NULL DEFAULT 0; -- jetons émis avant cet instant (epoch ms) refusés
ALTER TABLE users ADD COLUMN closed_at TEXT;
CREATE UNIQUE INDEX uq_users_handle ON users (handle) WHERE handle IS NOT NULL;

CREATE TABLE addresses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  line1 TEXT NOT NULL,
  line2 TEXT,
  city TEXT NOT NULL,
  province TEXT,
  postal_code TEXT,
  country TEXT NOT NULL DEFAULT 'CD',
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_addresses_user ON addresses (user_id);
-- Une seule adresse principale par utilisateur, garantie par la base.
CREATE UNIQUE INDEX uq_addresses_primary ON addresses (user_id) WHERE is_primary;
`,
  },
  {
    version: 4,
    name: 'back-office : équipe, rôles et paramètres de la plateforme',
    sql: `
-- Membres de l'équipe Pay243 (distincts des utilisateurs du wallet).
CREATE TABLE staff (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('super_admin', 'admin', 'compliance', 'finance', 'support', 'auditor')),
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  must_change_password BOOLEAN NOT NULL DEFAULT TRUE,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  sessions_valid_after BIGINT NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE UNIQUE INDEX uq_staff_email ON staff (email);

-- Paramètres modifiables à chaud par un super administrateur (taux, frais, plafonds…).
CREATE TABLE platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

-- Suspension des comptes utilisateurs et marchands par le back-office.
ALTER TABLE users ADD COLUMN suspended_reason TEXT;
ALTER TABLE users ADD COLUMN suspended_at TEXT;
ALTER TABLE merchants ADD COLUMN suspended_at TEXT;

ALTER TABLE admin_audit ADD COLUMN staff_id TEXT;
CREATE INDEX idx_admin_audit_created ON admin_audit (created_at);
CREATE INDEX idx_users_created ON users (created_at);
`,
  },
  {
    version: 5,
    name: "activation du compte après vérification d'identité",
    sql: `
-- Un compte ne peut effectuer aucune opération tant que son identité n'a pas été validée par l'équipe.
ALTER TABLE users ADD COLUMN activated_at TEXT;
UPDATE users SET activated_at = created_at WHERE kyc_level >= 2;
CREATE INDEX idx_users_not_activated ON users (created_at) WHERE activated_at IS NULL;
`,
  },
  {
    version: 6,
    name: "informations de l'entreprise (RCCM, adresse, contact, site web)",
    sql: `
ALTER TABLE merchants ADD COLUMN rccm TEXT;
ALTER TABLE merchants ADD COLUMN address_line TEXT;
ALTER TABLE merchants ADD COLUMN city TEXT;
ALTER TABLE merchants ADD COLUMN country TEXT;
ALTER TABLE merchants ADD COLUMN contact_phone TEXT;
ALTER TABLE merchants ADD COLUMN contact_email TEXT;
ALTER TABLE merchants ADD COLUMN fax TEXT;
ALTER TABLE merchants ADD COLUMN website TEXT;
-- Un numéro RCCM ne peut être rattaché qu'à un seul espace marchand.
CREATE UNIQUE INDEX idx_merchants_rccm ON merchants (rccm) WHERE rccm IS NOT NULL;
`,
  },
  {
    version: 7,
    name: 'support : demandes des utilisateurs et conversation avec l\'équipe',
    sql: `
CREATE TABLE support_tickets (
  id TEXT PRIMARY KEY,
  number BIGSERIAL UNIQUE,                 -- numéro lisible communiqué à l'utilisateur (#1001…)
  user_id TEXT NOT NULL REFERENCES users(id),
  subject TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','closed')),
  transaction_id TEXT,
  assigned_staff_id TEXT,
  assigned_name TEXT,
  user_unread INTEGER NOT NULL DEFAULT 0,  -- réponses du support non lues par l'utilisateur
  staff_unread INTEGER NOT NULL DEFAULT 0, -- messages de l'utilisateur non lus par l'équipe
  last_author TEXT,
  last_message_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
ALTER SEQUENCE support_tickets_number_seq RESTART WITH 1001;
CREATE INDEX idx_support_tickets_user ON support_tickets (user_id, last_message_at);
CREATE INDEX idx_support_tickets_status ON support_tickets (status, last_message_at);
CREATE TABLE support_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_type TEXT NOT NULL CHECK (author_type IN ('user','staff','system')),
  author_id TEXT,
  author_name TEXT,
  body TEXT NOT NULL,
  internal BOOLEAN NOT NULL DEFAULT FALSE, -- note interne : jamais montrée à l'utilisateur
  created_at TEXT NOT NULL
);
CREATE INDEX idx_support_messages_ticket ON support_messages (ticket_id, created_at);
`,
  },
  {
    version: 8,
    name: 'support : pièces jointes chiffrées',
    sql: `
CREATE TABLE support_files (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('user','staff')),
  owner_id TEXT NOT NULL,
  ticket_id TEXT REFERENCES support_tickets(id) ON DELETE CASCADE, -- renseignés à l'envoi du message
  message_id TEXT REFERENCES support_messages(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_support_files_ticket ON support_files (ticket_id);
CREATE INDEX idx_support_files_owner ON support_files (owner_type, owner_id, created_at);
`,
  },
  {
    version: 9,
    name: 'support : demandes closes en lecture seule (texte du message système)',
    sql: `
UPDATE support_messages SET body = 'Demande close par le support Pay243. Pour une autre question, ouvrez une nouvelle demande.'
 WHERE author_type = 'system' AND body = 'Demande close par le support Pay243. Un nouveau message de votre part la rouvre.';
`,
  },
  {
    version: 10,
    name: "espace marchand : activé par l'équipe, sur demande",
    // none : jamais demandé · requested : demande en attente · enabled : activé par l'équipe
    // rejected : demande refusée · disabled : désactivé par l'équipe. Seul « enabled » permet d'encaisser.
    // Les marchands qui ont déjà encaissé gardent leur accès (intégrations en production).
    sql: `
ALTER TABLE merchants ADD COLUMN access_status TEXT NOT NULL DEFAULT 'none' CHECK (access_status IN ('none','requested','enabled','rejected','disabled'));
ALTER TABLE merchants ADD COLUMN access_requested_at TEXT;
ALTER TABLE merchants ADD COLUMN access_request TEXT;
ALTER TABLE merchants ADD COLUMN access_decided_at TEXT;
ALTER TABLE merchants ADD COLUMN access_note TEXT;
UPDATE merchants SET access_status = 'enabled', access_decided_at = created_at
 WHERE EXISTS (SELECT 1 FROM payments p WHERE p.merchant_id = merchants.id);
CREATE INDEX idx_merchants_access ON merchants (access_status);
`,
  },
  {
    version: 11,
    name: 'marchands : numéros de commande du marchand sur les paiements, suivi des sorties',
    // order_refs : tableau JSON des références du marchand (n° de vente, de commande…) couvertes par le paiement.
    // Un paiement de panier peut couvrir plusieurs ventes ; le marchand peut les rattacher après coup.
    sql: `
ALTER TABLE payments ADD COLUMN order_refs TEXT;
CREATE INDEX idx_payments_merchant_status ON payments (merchant_id, status, created_at);
CREATE INDEX idx_txn_merchant ON transactions (merchant_id, created_at);
`,
  },
  {
    version: 12,
    name: 'marchands : répartition des paiements (part plateforme / part vendeurs)',
    // breakdown : tableau JSON des lignes de vente du paiement (montant, part plateforme, part vendeur, frais,
    // libérée ou non). Sert à réserver l'argent des vendeurs et à calculer les revenus retirables.
    sql: `
ALTER TABLE payments ADD COLUMN breakdown TEXT;
`,
  },
  {
    version: 13,
    name: 'paramètres : comptes bancaires enregistrés pour recevoir l\'argent',
    // Un compte par banque et devise (les comptes en RDC sont tenus en CDF ou en USD). Le titulaire porte
    // le nom de l'utilisateur ou la raison sociale de l'entreprise. Aucun virement automatique pour l'instant.
    sql: `
CREATE TABLE bank_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  bank_name TEXT NOT NULL,
  holder_name TEXT NOT NULL,
  account_number TEXT NOT NULL,
  swift TEXT,
  currency TEXT NOT NULL CHECK (currency IN ('CDF','USD')),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_bank_accounts_user ON bank_accounts (user_id, created_at);
CREATE UNIQUE INDEX uq_bank_accounts_number ON bank_accounts (user_id, account_number, currency);
`,
  },
  {
    version: 14,
    name: 'protection des achats : frais payés par l\'acheteur, versés au fonds de protection',
    // Payés par l'acheteur connecté en plus du prix ; fee reste la seule commission du marchand (net = amount - fee).
    sql: `
ALTER TABLE payments ADD COLUMN protection_fee BIGINT NOT NULL DEFAULT 0;
`,
  },
  {
    version: 15,
    name: 'protection des achats : litiges entre acheteurs et vendeurs',
    // status : open (conversation avec le vendeur) -> claim (remonté à Pay243) -> won_buyer | won_seller | closed.
    // held_amount : retenu sur le compte du vendeur (compte système dispute_hold) jusqu'à la décision.
    sql: `
CREATE TABLE disputes (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES payments(id),
  merchant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK (reason IN ('not_received','not_as_described')),
  status TEXT NOT NULL CHECK (status IN ('open','claim','won_buyer','won_seller','closed')),
  amount BIGINT NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL,
  held_amount BIGINT NOT NULL DEFAULT 0,
  refunded_amount BIGINT NOT NULL DEFAULT 0,
  outcome_note TEXT,
  decided_by TEXT,
  escalated_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_disputes_active ON disputes (payment_id) WHERE status IN ('open','claim');
CREATE INDEX idx_disputes_user ON disputes (user_id, created_at);
CREATE INDEX idx_disputes_merchant ON disputes (merchant_id, created_at);
CREATE INDEX idx_disputes_status ON disputes (status, created_at);
CREATE TABLE dispute_messages (
  id TEXT PRIMARY KEY,
  dispute_id TEXT NOT NULL REFERENCES disputes(id),
  author TEXT NOT NULL CHECK (author IN ('buyer','seller','staff','system')),
  author_name TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_dispute_messages ON dispute_messages (dispute_id, created_at);
`,
  },
  {
    version: 16,
    name: 'back-office : notes internes de l\'équipe sur un compte',
    // Jamais montrées à l'utilisateur.
    sql: `
CREATE TABLE user_notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  staff_id TEXT,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_user_notes_user ON user_notes (user_id, created_at);
`,
  },
  {
    version: 17,
    name: 'sécurité du compte : questions de sécurité, contact d\'urgence, document RCCM des entreprises',
    // security_questions : JSON [{question, hash}] (réponses hachées) ; emergency_contact : JSON ;
    // business_document_at : date d'envoi du document RCCM (comptes entreprise), fichier chiffré dans business_documents.
    sql: `
ALTER TABLE users ADD COLUMN security_questions TEXT;
ALTER TABLE users ADD COLUMN emergency_contact TEXT;
ALTER TABLE users ADD COLUMN business_document_at TEXT;
CREATE TABLE business_documents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('rccm')),
  storage_key TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_business_documents_user ON business_documents (user_id, created_at);
`,
  },
  {
    version: 18,
    name: 'back-office : badges d\'accès QR code (fiche publique seulement, jamais la clé)',
    // Le QR code (signé) n'est jamais enregistré : la fiche sert à lister et révoquer les badges.
    sql: `
CREATE TABLE admin_badges (
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  issued_by TEXT,
  revoked_at TEXT,
  revoked_by TEXT
);
`,
  },
  {
    version: 19,
    name: 'comptes entreprise : sous-comptes par service (solde séparé, clés API et liens de paiement propres)',
    // Chaque service a ses wallets (owner_type 'unit'). Un paiement (ou une clé API) rattaché à un service
    // crédite le solde de ce service ; sans service, le compte principal de l'entreprise (wallet 'merchant').
    sql: `
CREATE TABLE merchant_units (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX idx_merchant_units_merchant ON merchant_units (merchant_id, created_at);
CREATE UNIQUE INDEX uq_merchant_units_name ON merchant_units (merchant_id, lower(name)) WHERE archived_at IS NULL;
ALTER TABLE api_keys ADD COLUMN unit_id TEXT;
ALTER TABLE payments ADD COLUMN unit_id TEXT;
CREATE INDEX idx_payments_unit ON payments (unit_id, created_at) WHERE unit_id IS NOT NULL;
`,
  },
  {
    version: 20,
    name: 'réinitialisation du mot de passe par lien envoyé au titulaire (jamais visible du back-office)',
    // Seule l'empreinte SHA-256 du jeton est gardée : le lien n'existe que dans l'email du titulaire.
    sql: `
CREATE TABLE password_reset_links (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_password_reset_links_user ON password_reset_links (user_id, created_at);
`,
  },
  {
    version: 21,
    name: 'numéros de compte lisibles : AAAAMMJJ|PAY243|NNNNNNNN-R# (utilisateurs) et AAAAMMJJ|MCH|NNNNNNNN-R# (marchands)',
    // AAAAMMJJ : date d'inscription (heure de Kinshasa) ; NNNNNNNN : aléatoire ; R : rang d'enregistrement.
    // Les comptes existants sont numérotés dans l'ordre d'inscription ; les séquences reprennent à la suite.
    sql: `
CREATE SEQUENCE user_account_seq;
CREATE SEQUENCE merchant_account_seq;
ALTER TABLE users ADD COLUMN account_no TEXT;
ALTER TABLE merchants ADD COLUMN account_no TEXT;
WITH r AS (SELECT id, created_at, ROW_NUMBER() OVER (ORDER BY created_at, id) AS n FROM users)
UPDATE users SET account_no = to_char(substr(r.created_at, 1, 19)::timestamp + interval '1 hour', 'YYYYMMDD')
  || '|PAY243|' || lpad(floor(random() * 100000000)::bigint::text, 8, '0') || '-' || r.n || '#'
  FROM r WHERE r.id = users.id;
WITH r AS (SELECT id, created_at, ROW_NUMBER() OVER (ORDER BY created_at, id) AS n FROM merchants)
UPDATE merchants SET account_no = to_char(substr(r.created_at, 1, 19)::timestamp + interval '1 hour', 'YYYYMMDD')
  || '|MCH|' || lpad(floor(random() * 100000000)::bigint::text, 8, '0') || '-' || r.n || '#'
  FROM r WHERE r.id = merchants.id;
SELECT setval('user_account_seq', (SELECT COUNT(*) FROM users) + 1, false);
SELECT setval('merchant_account_seq', (SELECT COUNT(*) FROM merchants) + 1, false);
CREATE UNIQUE INDEX uq_users_account_no ON users (account_no);
CREATE UNIQUE INDEX uq_merchants_account_no ON merchants (account_no);
`,
  },
  {
    version: 22,
    name: 'numéro de compte de chaque service : AAAAMMJJ|SRV|NNNNNNNN-R#',
    // Même règle que les utilisateurs et les marchands ; rang compté à part pour les services (archivés compris).
    sql: `
CREATE SEQUENCE unit_account_seq;
ALTER TABLE merchant_units ADD COLUMN account_no TEXT;
WITH r AS (SELECT id, created_at, ROW_NUMBER() OVER (ORDER BY created_at, id) AS n FROM merchant_units)
UPDATE merchant_units SET account_no = to_char(substr(r.created_at, 1, 19)::timestamp + interval '1 hour', 'YYYYMMDD')
  || '|SRV|' || lpad(floor(random() * 100000000)::bigint::text, 8, '0') || '-' || r.n || '#'
  FROM r WHERE r.id = merchant_units.id;
SELECT setval('unit_account_seq', (SELECT COUNT(*) FROM merchant_units) + 1, false);
CREATE UNIQUE INDEX uq_merchant_units_account_no ON merchant_units (account_no);
`,
  },
  {
    version: 23,
    name: 'numéro des badges d\'accès : AAAAMMJJ|BDG|NNNNNNNN-R# (l\'identifiant bdg_… signé dans le QR code ne change pas)',
    sql: `
CREATE SEQUENCE badge_number_seq;
ALTER TABLE admin_badges ADD COLUMN badge_no TEXT;
WITH r AS (SELECT id, issued_at, ROW_NUMBER() OVER (ORDER BY issued_at, id) AS n FROM admin_badges)
UPDATE admin_badges SET badge_no = to_char(substr(r.issued_at, 1, 19)::timestamp + interval '1 hour', 'YYYYMMDD')
  || '|BDG|' || lpad(floor(random() * 100000000)::bigint::text, 8, '0') || '-' || r.n || '#'
  FROM r WHERE r.id = admin_badges.id;
SELECT setval('badge_number_seq', (SELECT COUNT(*) FROM admin_badges) + 1, false);
CREATE UNIQUE INDEX uq_admin_badges_badge_no ON admin_badges (badge_no);
`,
  },
  {
    version: 24,
    name: 'frais propres à chaque marchand (compte entreprise) ; NULL = frais de la plateforme',
    // JSON { merchant_percent, protection_percent, withdrawal_percent, spread_percent } : seules les clés réglées sont présentes.
    sql: `
ALTER TABLE merchants ADD COLUMN fee_overrides TEXT;
`,
  },
  {
    version: 25,
    name: "paiements et remboursements d'un service : l'acheteur voit le nom du service, jamais celui de l'entreprise mère",
    // Opérations déjà enregistrées : contrepartie et libellés par défaut (« Paiement X », « Remboursement X… ») passent au nom du service.
    sql: `
UPDATE transactions t SET metadata = jsonb_set(t.metadata::jsonb, '{counterparty}', to_jsonb(u.name))::text
  FROM payments p JOIN merchant_units u ON u.id = p.unit_id
  WHERE t.payment_id = p.id AND t.type IN ('payment', 'refund') AND t.metadata IS NOT NULL AND t.metadata::jsonb ? 'counterparty';
UPDATE transactions t SET description = 'Paiement ' || u.name
  FROM payments p JOIN merchant_units u ON u.id = p.unit_id JOIN merchants m ON m.id = p.merchant_id
  WHERE t.payment_id = p.id AND t.type = 'payment' AND t.description = 'Paiement ' || m.name;
UPDATE transactions t SET description = 'Remboursement ' || u.name || substr(t.description, length('Remboursement ' || m.name) + 1)
  FROM payments p JOIN merchant_units u ON u.id = p.unit_id JOIN merchants m ON m.id = p.merchant_id
  WHERE t.payment_id = p.id AND t.type = 'refund' AND left(t.description, length('Remboursement ' || m.name)) = 'Remboursement ' || m.name;
UPDATE transactions t SET description = 'Remboursement Protection des achats — ' || u.name
  FROM payments p JOIN merchant_units u ON u.id = p.unit_id JOIN merchants m ON m.id = p.merchant_id
  WHERE t.payment_id = p.id AND t.type = 'refund' AND t.description = 'Remboursement Protection des achats — ' || m.name;
`,
  },
  {
    version: 26,
    name: 'paiement des vendeurs : la description du versement indique l’acheteur (acheté par : nom)',
    // Versements déjà faits (« Payer le vendeur ») : ajoute le nom du compte Pay243 qui a payé la commande.
    sql: `
UPDATE transactions t SET description = t.description || ' — acheté par : ' || u.full_name
  FROM payments p JOIN users u ON u.id = p.customer_user_id
  WHERE t.payment_id = p.id AND t.type = 'payout' AND t.metadata LIKE '%"purpose":"seller_payout"%'
    AND t.description LIKE 'Paiement vendeur%' AND t.description NOT LIKE '%acheté par%' AND u.full_name IS NOT NULL;
`,
  },
  {
    version: 27,
    name: 'détail de la commande envoyé par le site marchand (objet, articles, HT, taxe), montré au client et au marchand',
    sql: `
ALTER TABLE payments ADD COLUMN details TEXT;
`,
  },
];
