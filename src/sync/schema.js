// Installé uniquement à l'activation sur une base PGlite indépendante.
export async function install(db) {
  await db.exec(`
    BEGIN;
    CREATE TABLE IF NOT EXISTS ec_folders(
      folder uuid PRIMARY KEY, company_id int UNIQUE NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
      permission text NOT NULL CHECK(permission IN ('owner','write','read','blocked'))
    );
    CREATE TABLE IF NOT EXISTS ec_dirty(
      folder uuid REFERENCES ec_folders, item text NOT NULL, PRIMARY KEY(folder,item)
    );
    CREATE TABLE IF NOT EXISTS ec_heads(
      folder uuid REFERENCES ec_folders, item text NOT NULL, seq bigserial UNIQUE,
      version jsonb NOT NULL, body jsonb, PRIMARY KEY(folder,item)
    );
    CREATE TABLE IF NOT EXISTS ec_positions(
      peer uuid, folder uuid REFERENCES ec_folders, pos bigint NOT NULL, meta_pos bigint DEFAULT 0, PRIMARY KEY(peer,folder)
    );
    ALTER TABLE ec_positions ADD COLUMN IF NOT EXISTS meta_pos bigint DEFAULT 0;
    CREATE TABLE IF NOT EXISTS ec_history(
      id bigserial PRIMARY KEY, folder uuid, peer uuid, message text NOT NULL, at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS ec_conflicts(
      id serial PRIMARY KEY, folder uuid REFERENCES ec_folders, item text, peer uuid,
      version jsonb NOT NULL, body jsonb, created_at timestamptz DEFAULT now(),
      UNIQUE(folder,item,peer)
    );
    ALTER TABLE entries ADD COLUMN IF NOT EXISTS ec_id uuid NOT NULL DEFAULT gen_random_uuid();
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS ec_id uuid NOT NULL DEFAULT gen_random_uuid();
    CREATE UNIQUE INDEX IF NOT EXISTS ec_entry_id ON entries(ec_id);
    CREATE UNIQUE INDEX IF NOT EXISTS ec_doc_id ON documents(ec_id);
    CREATE OR REPLACE FUNCTION ec_record_change() RETURNS trigger AS $$
    DECLARE
      cid int; k text; doc int; f ec_folders%ROWTYPE; locked boolean := false;
    BEGIN
      IF current_setting('ec.receiving',true) = 'on' THEN RETURN COALESCE(NEW,OLD); END IF;
      CASE TG_TABLE_NAME
        WHEN 'entry_lines' THEN
          SELECT company_id,document_id,'e:'||ec_id,status='validated' INTO cid,doc,k,locked
            FROM entries WHERE id=COALESCE(NEW.entry_id,OLD.entry_id);
        WHEN 'entries' THEN
          cid := COALESCE(NEW.company_id,OLD.company_id);
          k := 'e:'||COALESCE(NEW.ec_id,OLD.ec_id);
          doc := COALESCE(NEW.document_id,OLD.document_id);
          locked := TG_OP <> 'INSERT' AND OLD.status='validated';
        WHEN 'documents' THEN
          cid := COALESCE(NEW.company_id,OLD.company_id);
          k := 'd:'||COALESCE(NEW.ec_id,OLD.ec_id);
        WHEN 'document_pages' THEN doc := COALESCE(NEW.document_id,OLD.document_id);
        WHEN 'companies' THEN cid := COALESCE(NEW.id,OLD.id); k := 'profile';
        WHEN 'accounts' THEN cid := COALESCE(NEW.company_id,OLD.company_id); k := 'plan';
        WHEN 'immobilisations' THEN cid := COALESCE(NEW.company_id,OLD.company_id); k := 'assets';
        ELSE cid := COALESCE(NEW.company_id,OLD.company_id); k := 'tax';
      END CASE;
      IF doc IS NOT NULL THEN
        SELECT company_id,'d:'||ec_id INTO cid,k FROM documents WHERE id=doc;
      END IF;
      SELECT * INTO f FROM ec_folders WHERE company_id=cid;
      IF FOUND THEN
        IF f.permission IN ('read','blocked') THEN
          RAISE EXCEPTION 'Local Sync — dossier en lecture seule sur ce poste.';
        END IF;
        IF TG_TABLE_NAME='companies' AND TG_OP='DELETE' THEN
          RAISE EXCEPTION 'Local Sync — suppression du dossier partagé interdite.';
        END IF;
        IF TG_TABLE_NAME='closed_years' AND TG_OP='INSERT' AND EXISTS (
          SELECT 1 FROM ec_conflicts WHERE folder=f.folder
        ) THEN RAISE EXCEPTION 'Local Sync — résolvez les conflits avant la clôture.'; END IF;
        IF f.permission='write' THEN
          IF k IN ('tax','profile','assets') OR locked THEN
            RAISE EXCEPTION 'Local Sync — opération réservée au poste administrateur.';
          END IF;
          IF TG_TABLE_NAME='entries' AND TG_OP <> 'DELETE' THEN
            IF NEW.status='validated' THEN
              IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'Local Sync — validation réservée au poste administrateur.'; END IF;
              NEW.status := 'draft'; NEW.validated_by := NULL; NEW.validated_at := NULL;
            END IF;
          END IF;
        END IF;
        INSERT INTO ec_dirty VALUES(f.folder,k) ON CONFLICT DO NOTHING;
      END IF;
      RETURN COALESCE(NEW,OLD);
    END $$ LANGUAGE plpgsql;
    ${['companies','documents','entries','entry_lines','document_pages','accounts','declarations','declaration_mappings','closed_years','immobilisations'].map(table => `
      DROP TRIGGER IF EXISTS ec_sync ON ${table};
      CREATE TRIGGER ec_sync BEFORE INSERT OR UPDATE OR DELETE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION ec_record_change();`).join('\n')}
    COMMIT;`);
}
