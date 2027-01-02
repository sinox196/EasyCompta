import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { lockDataDir } from './lock.js';

// Deux moteurs, même SQL :
//  - cloud (DATABASE_URL) : serveur PostgreSQL ;
//  - version installée au cabinet (EC_DATA_DIR) : PostgreSQL intégré (PGlite), stocké dans
//    le dossier de données choisi à l'installation. Rien à installer en plus.
// Les montants NUMERIC sont renvoyés en string : on les garde en string et on les
// convertit explicitement (millimes) dans le code métier.
const { Pool } = pg;

export const DATA_DIR = process.env.DATABASE_URL ? null : process.env.EC_DATA_DIR || null;
const MEMORY = DATA_DIR === 'memory://'; // copie de travail du fil backup-files-worker.js

if (!process.env.DATABASE_URL && !DATA_DIR) {
  console.error(
    '[db] DATABASE_URL manquant. Sur Railway : ajoutez un service PostgreSQL et ' +
      'référencez ${{Postgres.DATABASE_URL}} dans les variables du service web.'
  );
}

const useSsl = process.env.PGSSL === 'true';

export const pool = DATA_DIR
  ? null
  : new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined,
      max: Number(process.env.PG_POOL_MAX || 10),
    });

// --- PostgreSQL intégré ---------------------------------------------------------------
let lite = null;
let liteReady = null;
const txStore = new AsyncLocalStorage();
// PGlite : une seule connexion. Une transaction en cours bloque les autres requêtes ;
// une requête lancée depuis l'intérieur de la transaction y est rattachée (sinon blocage).
// Les colonnes bytea arrivent en Uint8Array : converties en Buffer, comme avec pg
// (sinon toString('base64') donne « 255,216,… » et Claude refuse l'image).
function asPg(r) {
  const bin = (r.fields || []).filter((f) => f.dataTypeID === 17).map((f) => f.name);
  if (bin.length) {
    for (const row of r.rows) for (const k of bin) if (row[k] instanceof Uint8Array && !Buffer.isBuffer(row[k])) row[k] = Buffer.from(row[k].buffer, row[k].byteOffset, row[k].byteLength);
  }
  return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length, fields: r.fields };
}

// Prévient quand la comptabilité change (dossiers des clients, voir backup-files.js).
let listener = null;
export const onDataChange = (fn) => { listener = fn; };
const TRACKED = /\b(companies|documents|document_pages|entries|entry_lines|accounts|declarations|declaration_mappings|closed_years|immobilisations)\b/i;
async function liteQuery(db, text, params) {
  const r = await db.query(text, params);
  if (listener && r.affectedRows > 0 && TRACKED.test(text)) txStore.exit(listener); // hors de la transaction en cours
  return asPg(r);
}

export const dbFile = () => (DATA_DIR ? path.join(DATA_DIR, 'base') : null);

async function openLite() {
  if (MEMORY) {
    const { PGlite } = await import('@electric-sql/pglite');
    lite = await PGlite.create({ parsers: { 20: (v) => v } });
    return lite;
  }
  await lockDataDir(DATA_DIR); // jamais deux programmes sur la même base
  const { PGlite } = await import('@electric-sql/pglite');
  fs.mkdirSync(dbFile(), { recursive: true });
  // Mêmes conversions que node-postgres : bigint en string.
  lite = await PGlite.create({ dataDir: dbFile(), parsers: { 20: (v) => v } });
  return lite;
}

function getLite() {
  liteReady ||= openLite();
  return liteReady;
}

/** Ferme la base intégrée (sauvegarde à froid, restauration, arrêt). */
export async function closeDb() {
  if (!DATA_DIR || !liteReady) return;
  const db = await liteReady;
  liteReady = null;
  lite = null;
  await db.close();
}

/**
 * Remplace la base intégrée (restauration) : les requêtes attendent la fin de l'opération.
 * fn(dossier) reçoit le dossier de la base, base fermée.
 */
export async function replaceDb(fn) {
  const prev = liteReady;
  liteReady = (async () => {
    const old = prev ? await prev.catch(() => null) : null;
    if (old) await old.close();
    lite = null;
    try {
      await fn(dbFile());
    } finally {
      lite = null;
    }
    return openLite();
  })();
  await liteReady;
}

/** Base intégrée ouverte (sauvegarde : dumpDataDir). */
export const liteDb = () => getLite();

export async function query(text, params) {
  if (!DATA_DIR) return pool.query(text, params);
  const tx = txStore.getStore();
  if (tx) return liteQuery(tx, text, params);
  return liteQuery(await getLite(), text, params);
}

export async function withTransaction(fn) {
  if (DATA_DIR) {
    const current = txStore.getStore();
    if (current) return fn({ query: (text, params) => liteQuery(current, text, params) });
    const db = await getLite();
    return db.transaction((tx) => {
      const client = { query: (text, params) => liteQuery(tx, text, params) };
      return txStore.run(tx, () => fn(client));
    });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS users (
     id            SERIAL PRIMARY KEY,
     email         TEXT NOT NULL UNIQUE,
     name          TEXT NOT NULL DEFAULT '',
     password_hash TEXT NOT NULL,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS companies (
     id               SERIAL PRIMARY KEY,
     user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     name             TEXT NOT NULL,
     matricule_fiscal TEXT NOT NULL DEFAULT '',
     activity         TEXT NOT NULL DEFAULT '',
     sales_type       TEXT NOT NULL DEFAULT 'services',
     created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS documents (
     id            SERIAL PRIMARY KEY,
     company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
     user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     source        TEXT NOT NULL DEFAULT 'web',
     type_hint     TEXT NOT NULL DEFAULT 'auto',
     doc_type      TEXT,
     status        TEXT NOT NULL DEFAULT 'pending',
     original_name TEXT NOT NULL DEFAULT '',
     page_count    INTEGER NOT NULL DEFAULT 0,
     attempts      INTEGER NOT NULL DEFAULT 0,
     error         TEXT,
     warnings      JSONB NOT NULL DEFAULT '[]'::jsonb,
     extracted     JSONB,
     summary       TEXT,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     started_at    TIMESTAMPTZ,
     processed_at  TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS documents_status_idx ON documents(status, created_at)`,
  `CREATE INDEX IF NOT EXISTS documents_company_idx ON documents(company_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS document_pages (
     id          SERIAL PRIMARY KEY,
     document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     page_no     INTEGER NOT NULL,
     mime        TEXT NOT NULL,
     data        BYTEA NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS document_pages_doc_idx ON document_pages(document_id, page_no)`,
  `CREATE TABLE IF NOT EXISTS entries (
     id          SERIAL PRIMARY KEY,
     company_id  INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
     document_id INTEGER REFERENCES documents(id) ON DELETE CASCADE,
     journal     TEXT NOT NULL,
     entry_date  DATE NOT NULL,
     piece_ref   TEXT NOT NULL DEFAULT '',
     label       TEXT NOT NULL DEFAULT '',
     partner     TEXT NOT NULL DEFAULT '',
     partner_scope TEXT NOT NULL DEFAULT '',
     status      TEXT NOT NULL DEFAULT 'draft',
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS entries_company_idx ON entries(company_id, entry_date)`,
  `CREATE TABLE IF NOT EXISTS entry_lines (
     id            SERIAL PRIMARY KEY,
     entry_id      INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
     line_no       INTEGER NOT NULL DEFAULT 0,
     account       TEXT NOT NULL,
     account_label TEXT NOT NULL DEFAULT '',
     label         TEXT NOT NULL DEFAULT '',
     third_party   TEXT NOT NULL DEFAULT '',
     debit         NUMERIC(15,3) NOT NULL DEFAULT 0,
     credit        NUMERIC(15,3) NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS entry_lines_entry_idx ON entry_lines(entry_id)`,
  `CREATE TABLE IF NOT EXISTS pairing_tokens (
     token      TEXT PRIMARY KEY,
     user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE,
     expires_at TIMESTAMPTZ NOT NULL,
     used_at    TIMESTAMPTZ
   )`,
  // Règles apprises : quand l'utilisateur corrige le compte d'un fournisseur/client,
  // on s'en souvient pour les prochains documents du même tiers.
  `CREATE TABLE IF NOT EXISTS partner_rules (
     id            SERIAL PRIMARY KEY,
     company_id    INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
     partner_key   TEXT NOT NULL,
     account       TEXT NOT NULL,
     account_label TEXT NOT NULL DEFAULT '',
     updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     UNIQUE (company_id, partner_key)
   )`,
];

// Colonnes ajoutées après la première version (idempotent).
MIGRATIONS.push(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS retry_after TIMESTAMPTZ`);
// Anti-doublons : empreinte des fichiers envoyés, et accord explicite pour
// comptabiliser un document que l'IA a reconnu comme déjà importé.
MIGRATIONS.push(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_hash TEXT`);
MIGRATIONS.push(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS allow_duplicate BOOLEAN NOT NULL DEFAULT false`);
MIGRATIONS.push(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS duplicate_of INTEGER`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS documents_hash_idx ON documents(company_id, file_hash)`);
// Document séparé automatiquement d'un envoi qui en contenait plusieurs.
// À-nouveaux : 'auto' (calculés) ou 'manual' (balance d'ouverture saisie ou importée).
MIGRATIONS.push(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS opening TEXT`);
// Validation humaine : qui a validé l'écriture (bouton « Enregistrer et valider », saisie manuelle).
MIGRATIONS.push(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS validated_by INTEGER REFERENCES users(id) ON DELETE SET NULL`);
MIGRATIONS.push(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS validated_at TIMESTAMPTZ`);
MIGRATIONS.push(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS parent_id INTEGER REFERENCES documents(id) ON DELETE SET NULL`);
// Plan comptable propre à chaque société (initialisé avec le plan tunisien).
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS accounts (
   company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   code       TEXT NOT NULL,
   label      TEXT NOT NULL DEFAULT '',
   nature     TEXT NOT NULL DEFAULT 'C',
   sens       TEXT NOT NULL DEFAULT '',
   auxiliary  BOOLEAN NOT NULL DEFAULT false,
   created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   PRIMARY KEY (company_id, code)
 )`);
MIGRATIONS.push(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT ''`);
MIGRATIONS.push(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS plan_version INTEGER NOT NULL DEFAULT 0`);
// Cabinet multi-clients : accès d'autres utilisateurs à un dossier.
//  - staff  : collaborateur du cabinet, accès complet au dossier
//  - client : le client lui-même, qui envoie ses documents et suit leur traitement
MIGRATIONS.push(`ALTER TABLE users ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'cabinet'`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS company_members (
   company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
   role       TEXT NOT NULL DEFAULT 'client',
   created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   PRIMARY KEY (company_id, user_id)
 )`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS invitations (
   token      TEXT PRIMARY KEY,
   company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
   role       TEXT NOT NULL DEFAULT 'client',
   label      TEXT NOT NULL DEFAULT '',
   expires_at TIMESTAMPTZ NOT NULL,
   used_at    TIMESTAMPTZ,
   used_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
   created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
// Lettrage : même code sur une facture et son règlement.
MIGRATIONS.push(`ALTER TABLE entry_lines ADD COLUMN IF NOT EXISTS lettrage TEXT`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS entry_lines_account_idx ON entry_lines(account)`);
// Immobilisations créées automatiquement à partir des factures d'achat.
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS immobilisations (
   id               SERIAL PRIMARY KEY,
   company_id       INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   document_id      INTEGER REFERENCES documents(id) ON DELETE SET NULL,
   entry_line_id    INTEGER UNIQUE REFERENCES entry_lines(id) ON DELETE SET NULL,
   label            TEXT NOT NULL DEFAULT '',
   account          TEXT NOT NULL,
   acquisition_date DATE NOT NULL,
   value            NUMERIC(15,3) NOT NULL,
   rate             NUMERIC(6,3) NOT NULL,
   created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);

// Cabinets : chaque cabinet comptable est un espace séparé. Ses administrateurs voient tous
// ses dossiers, un collaborateur ceux qui lui sont affectés (company_access) ; un cabinet ne
// voit jamais les dossiers d'un autre cabinet. Les clients (kind = 'client') n'ont pas de cabinet.
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS cabinets (
   id         SERIAL PRIMARY KEY,
   name       TEXT NOT NULL DEFAULT '',
   created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
MIGRATIONS.push(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cabinet_id INTEGER REFERENCES cabinets(id) ON DELETE SET NULL`);
MIGRATIONS.push(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cabinet_role TEXT NOT NULL DEFAULT 'admin'`);
MIGRATIONS.push(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS cabinet_id INTEGER REFERENCES cabinets(id) ON DELETE SET NULL`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS companies_cabinet_idx ON companies(cabinet_id)`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS users_cabinet_idx ON users(cabinet_id)`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS cabinet_invitations (
   token      TEXT PRIMARY KEY,
   cabinet_id INTEGER NOT NULL REFERENCES cabinets(id) ON DELETE CASCADE,
   created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
   role       TEXT NOT NULL DEFAULT 'member',
   label      TEXT NOT NULL DEFAULT '',
   expires_at TIMESTAMPTZ NOT NULL,
   used_at    TIMESTAMPTZ,
   used_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
   created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
// Comptes existants : un cabinet par compte comptable, avec ses dossiers.
MIGRATIONS.push(`DO $mig$
 DECLARE r RECORD; cid INTEGER;
 BEGIN
   FOR r IN SELECT id, name, email FROM users WHERE kind <> 'client' AND cabinet_id IS NULL LOOP
     INSERT INTO cabinets (name) VALUES (COALESCE(NULLIF(r.name, ''), r.email)) RETURNING id INTO cid;
     UPDATE users SET cabinet_id = cid, cabinet_role = 'admin' WHERE id = r.id;
   END LOOP;
 END $mig$`);
MIGRATIONS.push(`UPDATE companies c SET cabinet_id = u.cabinet_id FROM users u
  WHERE c.user_id = u.id AND c.cabinet_id IS NULL AND u.cabinet_id IS NOT NULL`);

// Une seule fois : les collaborateurs déjà invités sur des dossiers (« collaborateur
// du cabinet ») rejoignent le cabinet de ces dossiers, si leur propre espace est vide.
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS app_flags (name TEXT PRIMARY KEY, done_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
MIGRATIONS.push(`DO $mig$
 DECLARE r RECORD;
 BEGIN
   IF EXISTS (SELECT 1 FROM app_flags WHERE name = 'staff_to_cabinet') THEN RETURN; END IF;
   FOR r IN SELECT u.id, u.cabinet_id AS old, min(c.cabinet_id) AS target
              FROM users u
              JOIN company_members m ON m.user_id = u.id AND m.role = 'staff'
              JOIN companies c ON c.id = m.company_id
             WHERE u.kind <> 'client' AND c.cabinet_id IS NOT NULL AND c.cabinet_id IS DISTINCT FROM u.cabinet_id
               AND NOT EXISTS (SELECT 1 FROM companies c2 WHERE c2.cabinet_id = u.cabinet_id)
               AND NOT EXISTS (SELECT 1 FROM users u2 WHERE u2.cabinet_id = u.cabinet_id AND u2.id <> u.id)
             GROUP BY u.id, u.cabinet_id
            HAVING count(DISTINCT c.cabinet_id) = 1
   LOOP
     UPDATE users SET cabinet_id = r.target, cabinet_role = 'member' WHERE id = r.id;
     DELETE FROM cabinets WHERE id = r.old AND NOT EXISTS (SELECT 1 FROM users WHERE cabinet_id = r.old);
   END LOOP;
   INSERT INTO app_flags (name) VALUES ('staff_to_cabinet');
 END $mig$`);

// Mot de passe oublié : lien à usage unique (seule l'empreinte du jeton est stockée).
// password_changed_at : les sessions ouvertes avant un changement de mot de passe sont refusées.
MIGRATIONS.push(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS password_resets (
   token_hash TEXT PRIMARY KEY,
   user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
   created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
   expires_at TIMESTAMPTZ NOT NULL,
   used_at    TIMESTAMPTZ,
   created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS password_resets_user_idx ON password_resets(user_id, created_at)`);

// Agent de traitement : note (pourquoi validée seule / question posée) et comptes proposés
// par écriture ; niveau d'autonomie choisi par le cabinet.
MIGRATIONS.push(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS agent_note TEXT`);
MIGRATIONS.push(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS agent_suggestions JSONB`);
// Ancien « mois de déclaration » (1.0.9-1.0.10) : remplacé par le mois de saisie (la date comptable,
// comme Axeane). Une écriture qui en avait un passe au 1er de ce mois.
MIGRATIONS.push(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS decl_month TEXT`);
MIGRATIONS.push(`UPDATE entries SET entry_date = to_date(decl_month || '-01', 'YYYY-MM-DD'), decl_month = NULL WHERE decl_month IS NOT NULL`);
// Mvt : numéro de mouvement par société, journal et mois (comme Axeane), attribué automatiquement.
MIGRATIONS.push(`ALTER TABLE entries ADD COLUMN IF NOT EXISTS mvt INTEGER`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS entries_mvt_idx ON entries(company_id, journal, entry_date)`);
MIGRATIONS.push(`ALTER TABLE cabinets ADD COLUMN IF NOT EXISTS agent_level TEXT NOT NULL DEFAULT 'auto'`);
MIGRATIONS.push(`ALTER TABLE cabinets ADD COLUMN IF NOT EXISTS agent_ai BOOLEAN NOT NULL DEFAULT true`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS entries_draft_idx ON entries(company_id) WHERE status = 'draft'`);

// Agent du chat : chaque action appliquée après confirmation est journalisée.
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS agent_actions (
   id         SERIAL PRIMARY KEY,
   company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
   kind       TEXT NOT NULL,
   summary    TEXT NOT NULL,
   payload    JSONB,
   created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS agent_actions_company_idx ON agent_actions(company_id, created_at DESC)`);
// Relevé bancaire : compte du plan comptable (532…) choisi à l'envoi.
MIGRATIONS.push(`ALTER TABLE documents ADD COLUMN IF NOT EXISTS bank_account TEXT`);
// --- Version installée au cabinet ---------------------------------------------------
// Côté éditeur (serveur cloud) : licences vendues, consommation IA par licence, relais
// des documents envoyés par téléphone. Côté installation locale : réglages (licence).
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS licenses (
   id           TEXT PRIMARY KEY,
   cabinet      TEXT NOT NULL,
   email        TEXT NOT NULL DEFAULT '',
   notes        TEXT NOT NULL DEFAULT '',
   issued       DATE NOT NULL,
   expires      DATE NOT NULL,
   ai           BOOLEAN NOT NULL DEFAULT true,
   relay        BOOLEAN NOT NULL DEFAULT true,
   token        TEXT NOT NULL,
   revoked_at   TIMESTAMPTZ,
   created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
   last_seen_at TIMESTAMPTZ,
   instance_version TEXT,
   directory    JSONB NOT NULL DEFAULT '[]'
 )`);
// Une licence ne s'active que sur un seul ordinateur.
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS machine_id TEXT`);
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS machine_name TEXT`);
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ`);
// Nombre d'utilisateurs du cabinet (0 = sans limite, anciennes licences), compte
// administrateur créé à l'installation (mot de passe initial, remis dans le fichier licence)
// et nombre d'utilisateurs déclaré par l'installation.
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS seats INTEGER NOT NULL DEFAULT 0`);
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS admin_password TEXT`);
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS users_count INTEGER`);
// Lien d'accès client : permanent, réutilisable, ouvre le dossier sans mot de passe.
MIGRATIONS.push(`ALTER TABLE invitations ADD COLUMN IF NOT EXISTS access_link BOOLEAN NOT NULL DEFAULT false`);
// Écritures modèles : comptes et libellés sans montants (écritures qui reviennent chaque mois).
// company_id NULL = modèle commun à tous les dossiers du cabinet.
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS entry_templates (
   id           SERIAL PRIMARY KEY,
   cabinet_id   INTEGER REFERENCES cabinets(id) ON DELETE CASCADE,
   company_id   INTEGER REFERENCES companies(id) ON DELETE CASCADE,
   name         TEXT NOT NULL,
   journal      TEXT NOT NULL DEFAULT 'OD',
   label        TEXT NOT NULL DEFAULT '',
   lines        JSONB NOT NULL DEFAULT '[]',
   created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
   use_count    INTEGER NOT NULL DEFAULT 0,
   last_used_at TIMESTAMPTZ,
   created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
   updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS entry_templates_company_idx ON entry_templates(company_id)`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS entry_templates_cabinet_idx ON entry_templates(cabinet_id)`);
// Clôture manuelle d'un exercice : plus aucune écriture ne peut y être ajoutée, modifiée ou
// supprimée (saisie, documents lus par l'IA, imports…). Contrôlé par la base elle-même ; le
// lettrage, la numérotation et les intitulés de comptes restent possibles.
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS closed_years (
   company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   year       INTEGER NOT NULL,
   closed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
   closed_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
   PRIMARY KEY (company_id, year)
 )`);
MIGRATIONS.push(`CREATE OR REPLACE FUNCTION ec_year_closed(cid INTEGER, d DATE) RETURNS BOOLEAN AS $$
  SELECT EXISTS (SELECT 1 FROM closed_years WHERE company_id = cid AND year = date_part('year', d)::int)
     AND EXISTS (SELECT 1 FROM companies WHERE id = cid)
$$ LANGUAGE sql STABLE`);
MIGRATIONS.push(`CREATE OR REPLACE FUNCTION ec_guard_entry() RETURNS trigger AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND ec_year_closed(OLD.company_id, OLD.entry_date) THEN
    RAISE EXCEPTION 'Exercice % clôturé : ses écritures ne peuvent plus être ajoutées, modifiées ni supprimées.', date_part('year', OLD.entry_date)::int;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND ec_year_closed(NEW.company_id, NEW.entry_date) THEN
    RAISE EXCEPTION 'Exercice % clôturé : aucune écriture ne peut y être ajoutée (document ou saisie datés de %).', date_part('year', NEW.entry_date)::int, date_part('year', NEW.entry_date)::int;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql`);
MIGRATIONS.push(`DROP TRIGGER IF EXISTS entries_closed_year ON entries`);
MIGRATIONS.push(`CREATE TRIGGER entries_closed_year BEFORE INSERT OR DELETE OR UPDATE OF entry_date, journal, status, label, company_id
  ON entries FOR EACH ROW EXECUTE FUNCTION ec_guard_entry()`);
MIGRATIONS.push(`CREATE OR REPLACE FUNCTION ec_guard_line() RETURNS trigger AS $$
DECLARE e RECORD;
BEGIN
  SELECT company_id, entry_date INTO e FROM entries WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.entry_id ELSE NEW.entry_id END;
  IF FOUND AND ec_year_closed(e.company_id, e.entry_date) THEN
    RAISE EXCEPTION 'Exercice % clôturé : ses écritures ne peuvent plus être modifiées.', date_part('year', e.entry_date)::int;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql`);
MIGRATIONS.push(`DROP TRIGGER IF EXISTS entry_lines_closed_year ON entry_lines`);
MIGRATIONS.push(`CREATE TRIGGER entry_lines_closed_year BEFORE INSERT OR DELETE OR UPDATE OF account, debit, credit, entry_id
  ON entry_lines FOR EACH ROW EXECUTE FUNCTION ec_guard_line()`);
// Droits de chaque collaborateur, donnés par l'administrateur (voir PERMISSIONS dans auth.js).
MIGRATIONS.push(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cabinet_perms JSONB NOT NULL DEFAULT '{}'::jsonb`);
// Affectation des dossiers aux collaborateurs, par l'administrateur : 'write' (lecture et
// modification), 'read' (lecture seule) ou 'none'. Sans ligne : le dossier est invisible.
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS company_access (
   company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
   level      TEXT NOT NULL DEFAULT 'none',
   updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
   updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   PRIMARY KEY (company_id, user_id)
 )`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS company_access_user_idx ON company_access(user_id)`);
// Une seule fois : les collaborateurs déjà en place gardent les dossiers qu'ils voyaient.
MIGRATIONS.push(`INSERT INTO company_access (company_id, user_id, level)
  SELECT c.id, u.id, 'write' FROM companies c JOIN users u ON u.cabinet_id = c.cabinet_id AND u.kind <> 'client' AND u.cabinet_role <> 'admin'
   WHERE NOT EXISTS (SELECT 1 FROM app_flags WHERE name = 'company_access') ON CONFLICT DO NOTHING`);
MIGRATIONS.push(`INSERT INTO app_flags (name) VALUES ('company_access') ON CONFLICT DO NOTHING`);
// À-nouveaux automatiques seulement après la clôture de l'exercice précédent.
MIGRATIONS.push(`DELETE FROM entries e WHERE e.journal = 'AN' AND e.opening = 'auto'
  AND NOT EXISTS (SELECT 1 FROM closed_years cy WHERE cy.company_id = e.company_id
                   AND cy.year IN (date_part('year', e.entry_date)::int, date_part('year', e.entry_date)::int - 1))`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS license_ai_usage (
   id            SERIAL PRIMARY KEY,
   license_id    TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
   at            TIMESTAMPTZ NOT NULL DEFAULT now(),
   model         TEXT NOT NULL DEFAULT '',
   input_tokens  INTEGER NOT NULL DEFAULT 0,
   output_tokens INTEGER NOT NULL DEFAULT 0
 )`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS license_ai_usage_idx ON license_ai_usage(license_id, at)`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS relay_devices (
   token_hash    TEXT PRIMARY KEY,
   license_id    TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
   label         TEXT NOT NULL DEFAULT '',
   local_user_id INTEGER,
   created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
   last_used_at  TIMESTAMPTZ
 )`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS relay_inbox (
   id            SERIAL PRIMARY KEY,
   license_id    TEXT NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
   device_hash   TEXT NOT NULL DEFAULT '',
   local_user_id INTEGER,
   company_id    INTEGER NOT NULL,
   type_hint     TEXT NOT NULL DEFAULT 'auto',
   bank_account  TEXT,
   original_name TEXT NOT NULL DEFAULT '',
   page_count    INTEGER NOT NULL DEFAULT 1,
   created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
   fetched_at    TIMESTAMPTZ
 )`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS relay_inbox_pending_idx ON relay_inbox(license_id) WHERE fetched_at IS NULL`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS relay_pages (
   inbox_id INTEGER NOT NULL REFERENCES relay_inbox(id) ON DELETE CASCADE,
   page_no  INTEGER NOT NULL,
   mime     TEXT NOT NULL,
   data     BYTEA NOT NULL,
   PRIMARY KEY (inbox_id, page_no)
 )`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS app_settings (
   key        TEXT PRIMARY KEY,
   value      TEXT NOT NULL,
   updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
// Déclaration mensuelle : comptes repris par chaque rubrique (personnalisation par société)
// et déclarations du mois (montants saisis, rubriques validées, photo figée une fois validée).
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS declaration_mappings (
   company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   rubrique   TEXT NOT NULL,
   config     JSONB NOT NULL,
   updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   PRIMARY KEY (company_id, rubrique)
 )`);
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS declarations (
   company_id   INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
   month        TEXT NOT NULL,
   status       TEXT NOT NULL DEFAULT 'draft',
   overrides    JSONB NOT NULL DEFAULT '{}',
   checks       JSONB NOT NULL DEFAULT '{}',
   snapshot     JSONB,
   validated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
   validated_at TIMESTAMPTZ,
   updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
   PRIMARY KEY (company_id, month)
 )`);
// Demandes de licence envoyées depuis la page de présentation (/decouvrir).
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS license_requests (
   id         SERIAL PRIMARY KEY,
   cabinet    TEXT NOT NULL,
   name       TEXT NOT NULL DEFAULT '',
   email      TEXT NOT NULL,
   phone      TEXT NOT NULL DEFAULT '',
   city       TEXT NOT NULL DEFAULT '',
   plan       TEXT NOT NULL DEFAULT '',
   users      INTEGER,
   message    TEXT NOT NULL DEFAULT '',
   status     TEXT NOT NULL DEFAULT 'new',
   created_at TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);

// Accord donné avec la demande : politique de protection des données acceptée (version) et date.
MIGRATIONS.push(`ALTER TABLE license_requests ADD COLUMN IF NOT EXISTS consent_version TEXT`);
MIGRATIONS.push(`ALTER TABLE license_requests ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ`);

// Pages IA : forfait choisi par le cabinet, pages comprises par mois (NULL : sans limite) et
// pages ajoutées pour un mois. Changés par l'éditeur sans nouvelle clé de licence.
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT ''`);
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS ai_pages INTEGER`);
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS ai_extra INTEGER NOT NULL DEFAULT 0`);
MIGRATIONS.push(`ALTER TABLE licenses ADD COLUMN IF NOT EXISTS ai_extra_month TEXT NOT NULL DEFAULT ''`);
MIGRATIONS.push(`ALTER TABLE license_ai_usage ADD COLUMN IF NOT EXISTS pages INTEGER NOT NULL DEFAULT 0`);
// Pages lues par l'IA, par dossier (gardées même si le document est supprimé).
MIGRATIONS.push(`CREATE TABLE IF NOT EXISTS ai_page_reads (
   id          SERIAL PRIMARY KEY,
   company_id  INTEGER REFERENCES companies(id) ON DELETE SET NULL,
   cabinet_id  INTEGER REFERENCES cabinets(id) ON DELETE SET NULL,
   document_id INTEGER,
   pages       INTEGER NOT NULL,
   at          TIMESTAMPTZ NOT NULL DEFAULT now()
 )`);
MIGRATIONS.push(`CREATE INDEX IF NOT EXISTS ai_page_reads_idx ON ai_page_reads(company_id, at)`);
// Une seule fois : documents déjà lus avant ce compteur.
MIGRATIONS.push(`INSERT INTO ai_page_reads (company_id, cabinet_id, document_id, pages, at)
  SELECT d.company_id, c.cabinet_id, d.id, GREATEST(d.page_count, 1), COALESCE(d.processed_at, d.created_at)
    FROM documents d JOIN companies c ON c.id = d.company_id
   WHERE d.extracted IS NOT NULL AND d.parent_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM app_flags WHERE name = 'ai_page_reads')`);
MIGRATIONS.push(`INSERT INTO app_flags (name) VALUES ('ai_page_reads') ON CONFLICT DO NOTHING`);

// Numérote (Mvt) les écritures qui n'ont pas encore de numéro : à la suite du plus grand numéro
// du même journal et du même mois, dans l'ordre des dates. Référence vide → « mois-Mvt » (ex. 1-12),
// comme Axeane. Appelé après chaque modification des écritures (et au démarrage pour l'existant).
export async function numberEntries(companyId = null) {
  const only = companyId ? 'AND company_id = $1' : '';
  await query(
    `WITH g AS (SELECT company_id, journal, to_char(entry_date, 'YYYY-MM') AS m, max(mvt) AS mx
                  FROM entries WHERE true ${only} GROUP BY 1, 2, 3),
          n AS (SELECT id, company_id, journal, to_char(entry_date, 'YYYY-MM') AS m,
                       row_number() OVER (PARTITION BY company_id, journal, to_char(entry_date, 'YYYY-MM') ORDER BY entry_date, id) AS k
                  FROM entries WHERE mvt IS NULL ${only})
     UPDATE entries e SET mvt = COALESCE(g.mx, 0) + n.k,
            piece_ref = CASE WHEN e.piece_ref = '' THEN date_part('month', e.entry_date)::int || '-' || (COALESCE(g.mx, 0) + n.k) ELSE e.piece_ref END
       FROM n JOIN g ON g.company_id = n.company_id AND g.journal = n.journal AND g.m = n.m
      WHERE e.id = n.id`,
    companyId ? [companyId] : []
  );
}

export async function migrate() {
  for (const sql of MIGRATIONS) {
    // Base intégrée : une migration peut contenir plusieurs instructions.
    if (DATA_DIR) await (await getLite()).exec(sql);
    else await query(sql);
  }
  await numberEntries();
  // Documents restés "processing" après un redémarrage : on les remet en file.
  await query(
    `UPDATE documents SET status = 'pending'
      WHERE status = 'processing' AND started_at < now() - interval '10 minutes'`
  );
}
