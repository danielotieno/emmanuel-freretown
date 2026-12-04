-- The electorate snapshot (#33): exactly as in docs/architecture/database-design.md §7.2 and §7.3.
-- Who is eligible follows D22, D54 and D71; the snapshot is frozen when nominations close
-- (invariant 5), and nominations can't close unless every accepted candidate is in it
-- (invariant 6, EL007).

-- ---------------------------------------------------------------- who is eligible
-- Members approved (or imported, D47) before nominations opened (D22), whose record is ACTIVE
-- or INACTIVE now (D71), and, by scope (D54):
-- * HBC: assigned to the HBC as at the moment nominations opened;
-- * DEPARTMENT: a membership of the department that stood at that moment and is CONFIRMED (E4,
--   D62): a declared membership never votes, and one declared later can't count;
-- * PARISH: every such member, whatever their HBC.
-- remote_allowed: the member has a personal phone (E1). Nothing before nominations open.
-- Runs with the caller's rights: the module reads it to show the committee who is eligible
-- before the freeze, and freeze_electorate() writes the snapshot from it.
CREATE FUNCTION public.electorate_members(p_election_id uuid)
RETURNS TABLE (member_id uuid, remote_allowed boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id, m.phone_e164 IS NOT NULL
    FROM public.election e
    JOIN public.member m
      ON m.created_at < e.nominations_opened_at
     AND m.status IN ('ACTIVE', 'INACTIVE')
   WHERE e.id = p_election_id
     AND e.nominations_opened_at IS NOT NULL
     AND CASE e.scope_type
           WHEN 'PARISH' THEN true
           WHEN 'HBC' THEN EXISTS (
             SELECT 1 FROM public.member_hbc_assignment a
              WHERE a.member_id = m.id AND a.hbc_id = e.hbc_id
                AND a.valid_from <= e.nominations_opened_at
                AND (a.valid_to IS NULL OR a.valid_to > e.nominations_opened_at))
           WHEN 'DEPARTMENT' THEN EXISTS (
             SELECT 1 FROM public.department_membership d
              WHERE d.member_id = m.id AND d.department_id = e.department_id
                AND d.state = 'CONFIRMED'
                AND d.valid_from <= e.nominations_opened_at
                AND (d.valid_to IS NULL OR d.valid_to > e.nominations_opened_at))
           ELSE false
         END
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------- the freeze
-- When an election moves from NOMINATIONS_OPEN to NOMINATIONS_CLOSED, in the same statement:
-- writes electorate_entry from electorate_members(), then refuses (EL007), undoing the close,
-- if an ACCEPTED candidate is not in it. election_guard has already refused a close while a
-- nomination is undecided (EL004). The status moves one step forward only, so this runs once
-- per election; app_runtime may only read electorate_entry, so the snapshot never changes after.
CREATE FUNCTION public.freeze_electorate()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.electorate_entry (election_id, member_id, remote_allowed)
  SELECT NEW.id, x.member_id, x.remote_allowed FROM public.electorate_members(NEW.id) x;

  IF EXISTS (SELECT 1 FROM public.candidate c
              WHERE c.election_id = NEW.id AND c.status = 'ACCEPTED'
                AND NOT EXISTS (SELECT 1 FROM public.electorate_entry ee
                                 WHERE ee.election_id = NEW.id AND ee.member_id = c.member_id)) THEN
    RAISE EXCEPTION 'every accepted candidate must be in the electorate' USING ERRCODE = 'EL007';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

CREATE TRIGGER election_freeze_electorate
  AFTER UPDATE OF status ON public.election
  FOR EACH ROW
  WHEN (OLD.status = 'NOMINATIONS_OPEN' AND NEW.status = 'NOMINATIONS_CLOSED')
  EXECUTE FUNCTION public.freeze_electorate();
--> statement-breakpoint

-- ---------------------------------------------------------------- privileges (§7.3)
-- Read only: written by freeze_electorate(), removed by #121's job as the owner (D51).
REVOKE ALL ON electorate_entry FROM app_runtime, readonly_ops;
--> statement-breakpoint
GRANT SELECT ON electorate_entry TO app_runtime, readonly_ops;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.electorate_members(uuid), public.freeze_electorate() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.electorate_members(uuid) TO app_runtime, readonly_ops;
