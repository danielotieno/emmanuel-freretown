-- Super Administrator and Election Committee Member apart (#206, D76, amends ADR 0004 §5):
-- exactly as in docs/architecture/database-design.md §7.12. role_assignment_guard as in
-- migration 0018, plus the refusal EL015: no one holds both roles at once, whoever grants them.
-- Grants already made are not changed: if anyone already holds both, the migration stops, so the
-- deploy stops before the upload, and a Super Administrator revokes one of them first.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.role_assignment s
               JOIN public.role_assignment c
                 ON c.user_id = s.user_id AND c.role = 'ELECTION_COMMITTEE_MEMBER'
                AND c.revoked_at IS NULL
              WHERE s.role = 'SUPER_ADMIN' AND s.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'a staff user holds both Super Administrator and Election Committee Member: revoke one before this migration (D76)' USING ERRCODE = 'EL015';
  END IF;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.role_assignment_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.scope_type IS DISTINCT FROM OLD.scope_type
       OR NEW.scope_id IS DISTINCT FROM OLD.scope_id
       OR NEW.granted_by_user_id IS DISTINCT FROM OLD.granted_by_user_id
       OR NEW.granted_at IS DISTINCT FROM OLD.granted_at
       OR NEW.member_id IS DISTINCT FROM OLD.member_id
       OR NEW.no_member_record IS DISTINCT FROM OLD.no_member_record
       OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
      RAISE EXCEPTION 'a role grant never changes; it is revoked' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- D76: grants for one staff user queue, so two transactions can't each miss the other's.
  IF NEW.revoked_at IS NULL AND NEW.role IN ('SUPER_ADMIN', 'ELECTION_COMMITTEE_MEMBER') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('role_assignment:' || NEW.user_id, 0));
    IF EXISTS (SELECT 1 FROM public.role_assignment r
                WHERE r.user_id = NEW.user_id AND r.revoked_at IS NULL
                  AND r.role = CASE NEW.role WHEN 'SUPER_ADMIN' THEN 'ELECTION_COMMITTEE_MEMBER'
                                             ELSE 'SUPER_ADMIN' END) THEN
      RAISE EXCEPTION 'a Super Administrator is never an election committee member' USING ERRCODE = 'EL015';
    END IF;
  END IF;

  IF NEW.role = 'ELECTION_COMMITTEE_MEMBER' AND NEW.member_id IS NOT NULL THEN
    PERFORM 1 FROM public.member m WHERE m.id = NEW.member_id FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM public.candidate c
                WHERE c.member_id = NEW.member_id
                  AND c.status IN ('NOMINATED','ACCEPTED','TIED')) THEN
      RAISE EXCEPTION 'a candidate cannot be an election committee member' USING ERRCODE = 'EL002';
    END IF;
  END IF;
  RETURN NEW;
END $$;
