-- The electorate's inputs (#219): exactly as in docs/architecture/database-design.md §4, "The
-- electorate's inputs". The electorate is frozen from member.created_at (D22) and the HBC and
-- department periods (D54, §7.6), so for every role but the tables' owner the database clock
-- dates them, and a closed period never changes. A guard refuses (check_violation); it never
-- rewrites the value. The owner is exempt: migrations, redact_closed_member(), and the scripts
-- and test helpers run with owner credentials that date demo members back.

-- app_runtime keeps its table-wide INSERT (Drizzle's insert() names every column and sends
-- DEFAULT, which is now()); UPDATE is narrowed to the columns the transfer, the member edit and
-- the roster confirmation (#171) change. Revoking UPDATE on a table revokes its column grants too.
REVOKE UPDATE ON member_hbc_assignment, department_membership FROM app_runtime;
--> statement-breakpoint
GRANT UPDATE (valid_to) ON member_hbc_assignment TO app_runtime;
--> statement-breakpoint
GRANT UPDATE (state, valid_to, confirmed_by_user_id, confirmed_at)
  ON department_membership TO app_runtime;
--> statement-breakpoint

-- ---------------------------------------------------------------- member
-- created_at is the insert's now(): approval and the import (D47) send DEFAULT. It can't be
-- updated by app_runtime (migration 0012's column grants).
CREATE FUNCTION public.member_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID),
                 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF NEW.created_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'a member''s created_at is the database clock' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER member_guard
  BEFORE INSERT ON public.member
  FOR EACH ROW EXECUTE FUNCTION public.member_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- HBC periods
-- A period starts at the insert's now(), open, and is closed once, at the update's now(): an
-- HBC transfer closes the old period and starts the new one at the same instant.
CREATE FUNCTION public.member_hbc_assignment_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID),
                 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.valid_from IS DISTINCT FROM now() OR NEW.valid_to IS NOT NULL THEN
      RAISE EXCEPTION 'an HBC period starts now, open' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.valid_to IS NOT NULL THEN
    RAISE EXCEPTION 'HBC period % is closed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.member_id IS DISTINCT FROM OLD.member_id
     OR NEW.hbc_id IS DISTINCT FROM OLD.hbc_id
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
    RAISE EXCEPTION 'HBC period % can only be closed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.valid_to IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'an HBC period closes now' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER member_hbc_assignment_guard
  BEFORE INSERT OR UPDATE ON public.member_hbc_assignment
  FOR EACH ROW EXECUTE FUNCTION public.member_hbc_assignment_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- department periods
-- A period starts at the insert's now(), open and DECLARED: a confirmation never starts a period
-- (§7.6, D62). While open it may be confirmed in place, DECLARED -> CONFIRMED at the update's
-- now() (#171), and closed once, at the update's now() (a member edit that removes it).
CREATE FUNCTION public.department_membership_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_has_role(current_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID),
                 'USAGE') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.valid_from IS DISTINCT FROM now() OR NEW.valid_to IS NOT NULL
       OR NEW.state <> 'DECLARED' THEN
      RAISE EXCEPTION 'a department period starts now, open and declared'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.valid_to IS NOT NULL THEN
    RAISE EXCEPTION 'department period % is closed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.member_id IS DISTINCT FROM OLD.member_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
    RAISE EXCEPTION 'department period % can only be confirmed or closed', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.valid_to IS NOT NULL AND NEW.valid_to IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'a department period closes now' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.state, NEW.confirmed_by_user_id, NEW.confirmed_at)
       IS DISTINCT FROM (OLD.state, OLD.confirmed_by_user_id, OLD.confirmed_at)
     AND NOT (OLD.state = 'DECLARED' AND NEW.state = 'CONFIRMED'
              AND NEW.confirmed_at IS NOT DISTINCT FROM now()) THEN
    RAISE EXCEPTION 'a department period is confirmed once, now' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER department_membership_guard
  BEFORE INSERT OR UPDATE ON public.department_membership
  FOR EACH ROW EXECUTE FUNCTION public.department_membership_guard();
