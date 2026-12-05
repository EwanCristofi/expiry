-- F-24 — Affectation des utilisateurs aux zones de stockage.
-- Idempotent. Safe to re-run.
--
-- Règle métier (appliquée côté API + JWT à la connexion) :
--   0 affectation  → zone accessible à tous les utilisateurs de la pharmacie
--   1+ affectations → zone accessible uniquement aux utilisateurs listés
--   admin (rôle DB) → toutes les zones
--
-- Cohérence inter-pharmacies : FK composites (zone, pharmacy) et (user, pharmacy).

-- Index uniques supportant les FK composites.
CREATE UNIQUE INDEX IF NOT EXISTS users_id_pharmacy_id_uidx
  ON users (id, pharmacy_id);

CREATE UNIQUE INDEX IF NOT EXISTS zones_stockage_id_pharmacy_id_uidx
  ON zones_stockage (id, pharmacy_id);

CREATE TABLE IF NOT EXISTS zone_user_assignments (
  pharmacy_id UUID NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  zone_id INTEGER NOT NULL,
  user_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (zone_id, user_id),
  CONSTRAINT zone_user_assignments_zone_pharmacy_fkey
    FOREIGN KEY (zone_id, pharmacy_id)
    REFERENCES zones_stockage (id, pharmacy_id)
    ON DELETE CASCADE,
  CONSTRAINT zone_user_assignments_user_pharmacy_fkey
    FOREIGN KEY (user_id, pharmacy_id)
    REFERENCES users (id, pharmacy_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS zone_user_assignments_pharmacy_user_idx
  ON zone_user_assignments (pharmacy_id, user_id);

CREATE INDEX IF NOT EXISTS zone_user_assignments_pharmacy_zone_idx
  ON zone_user_assignments (pharmacy_id, zone_id);

COMMENT ON TABLE zone_user_assignments IS
  'F-24 zone↔user assignments; empty set for a zone means shared with whole pharmacy; RLS tenant isolation';

GRANT SELECT, INSERT, DELETE ON zone_user_assignments TO expiry_app;

ALTER TABLE zone_user_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE zone_user_assignments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS zone_user_assignments_tenant_isolation ON zone_user_assignments;
CREATE POLICY zone_user_assignments_tenant_isolation ON zone_user_assignments
  FOR ALL
  TO expiry_app
  USING (pharmacy_id = NULLIF(current_setting('app.pharmacy_id', true), '')::uuid)
  WITH CHECK (pharmacy_id = NULLIF(current_setting('app.pharmacy_id', true), '')::uuid);
