-- F-09 — Journal d’audit de sécurité (append-only).
-- Idempotent. Safe to re-run.
--
-- Accès : uniquement le rôle propriétaire Neon (createSql / DATABASE_URL).
-- expiry_app n’a aucun privilège ; RLS FORCE sans policy → refus si rôle app.
-- Pas d’API publique de lecture. Pas de FK users (rétention après DELETE membre).

CREATE TABLE IF NOT EXISTS security_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pharmacy_id UUID REFERENCES pharmacies(id) ON DELETE SET NULL,
  actor_user_id UUID,
  action TEXT NOT NULL,
  target_user_id UUID,
  result TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT security_audit_logs_action_check CHECK (
    action IN (
      'team_member_created',
      'team_member_updated',
      'team_member_role_changed',
      'team_member_password_changed',
      'team_member_activated',
      'team_member_deactivated',
      'team_member_deleted',
      'pharmacy_suspended',
      'pharmacy_reactivated',
      'password_reset_completed'
    )
  ),
  CONSTRAINT security_audit_logs_result_check CHECK (
    result IN ('success', 'failure')
  )
);

CREATE INDEX IF NOT EXISTS security_audit_logs_pharmacy_created_idx
  ON security_audit_logs (pharmacy_id, created_at DESC);

CREATE INDEX IF NOT EXISTS security_audit_logs_action_created_idx
  ON security_audit_logs (action, created_at DESC);

CREATE INDEX IF NOT EXISTS security_audit_logs_actor_created_idx
  ON security_audit_logs (actor_user_id, created_at DESC);

COMMENT ON TABLE security_audit_logs IS
  'F-09 append-only security audit trail; server owner role only; no PII/secrets in metadata';

-- Append-only : bloque UPDATE / DELETE applicatifs.
CREATE OR REPLACE FUNCTION deny_security_audit_logs_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'security_audit_logs is append-only';
END;
$$;

DROP TRIGGER IF EXISTS security_audit_logs_no_update ON security_audit_logs;
CREATE TRIGGER security_audit_logs_no_update
  BEFORE UPDATE ON security_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION deny_security_audit_logs_mutation();

DROP TRIGGER IF EXISTS security_audit_logs_no_delete ON security_audit_logs;
CREATE TRIGGER security_audit_logs_no_delete
  BEFORE DELETE ON security_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION deny_security_audit_logs_mutation();

-- Isolation : aucun droit pour le rôle tenant / public.
REVOKE ALL ON TABLE security_audit_logs FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'expiry_app') THEN
    REVOKE ALL ON TABLE security_audit_logs FROM expiry_app;
  END IF;
END $$;

ALTER TABLE security_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_audit_logs FORCE ROW LEVEL SECURITY;

-- Pas de policy pour expiry_app → accès refusé sous ce rôle.
-- Le superuser / owner Neon (createSql) contourne RLS comme pour users/pharmacies.
