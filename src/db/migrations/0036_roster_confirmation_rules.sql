-- The department roster confirmation (#171, D62): exactly as in
-- docs/architecture/database-design.md §4 ("The electorate's inputs") and §7.11. Migration 0035
-- added department_membership.confirmed_in_election_id, its check and its index.
--
-- Every function is SET search_path = pg_catalog, pg_temp with tables schema-qualified.
-- CREATE OR REPLACE keeps each replaced function's owner, grants and triggers.

-- ---------------------------------------------------------------- the key
-- A confirmation names the list check it was signed on, which holds who signed and on what date.
-- Here, not in the Drizzle schema: membership.ts and elections.ts can't import each other.
ALTER TABLE public.department_membership
  ADD CONSTRAINT department_membership_confirmed_in_fk
  FOREIGN KEY (confirmed_in_election_id) REFERENCES public.election_list_check(election_id);
--> statement-breakpoint

GRANT UPDATE (confirmed_in_election_id) ON public.department_membership TO app_runtime;
--> statement-breakpoint

-- ---------------------------------------------------------------- department periods
-- department_membership_guard as in 0027, with: a confirmation only on its department's signed
-- list (confirmed_in_election_id), recorded in the same transaction while that department
-- election's nominations are open, of a period that began no later than they opened, for a
-- member created before then and ACTIVE or INACTIVE. confirmed_in_election_id changes only with
-- the confirmation; the owner (remove_election_records) clears it.
CREATE OR REPLACE FUNCTION public.department_membership_guard()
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
  IF (NEW.state, NEW.confirmed_by_user_id, NEW.confirmed_at, NEW.confirmed_in_election_id)
       IS DISTINCT FROM
     (OLD.state, OLD.confirmed_by_user_id, OLD.confirmed_at, OLD.confirmed_in_election_id) THEN
    IF NOT (OLD.state = 'DECLARED' AND NEW.state = 'CONFIRMED'
            AND NEW.confirmed_at IS NOT DISTINCT FROM now()) THEN
      RAISE EXCEPTION 'a department period is confirmed once, now' USING ERRCODE = 'check_violation';
    END IF;
    -- On its department's signed list, recorded in this transaction while nominations are
    -- open, declared before they opened, by a member who can be listed (#171, D62).
    IF NOT EXISTS (
      SELECT 1 FROM public.election_list_check c
        JOIN public.election e ON e.id = c.election_id
        JOIN public.member m ON m.id = NEW.member_id
       WHERE c.election_id = NEW.confirmed_in_election_id
         AND c.recorded_at = now()
         AND e.status = 'NOMINATIONS_OPEN' AND e.scope_type = 'DEPARTMENT'
         AND e.department_id = NEW.department_id
         AND OLD.valid_from <= e.nominations_opened_at
         AND m.created_at < e.nominations_opened_at
         AND m.status IN ('ACTIVE', 'INACTIVE')) THEN
      RAISE EXCEPTION 'a department period is confirmed on its department''s signed list'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- removal (§7.10)
-- remove_election_records as in 0034, with two changes (D51, D62: who signed, and on what
-- date, go with the electorate):
-- * confirmed_in_election_id is cleared on the department periods confirmed on the list check
--   before it is deleted: the confirmation stays. The audit entry counts them
--   (rosterConfirmations).
-- * The signer's role and the date signed are taken out of the election.record_list_check entry
--   (#139 left them there), leaving its counts.
CREATE OR REPLACE FUNCTION public.remove_election_records(p_election_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  f record;
  v_positions integer;
  v_checkins integer;
  v_participation integer;
  v_electorate integer;
  v_ballots integer;
  v_list_removals integer;
  v_roster integer;
BEGIN
  PERFORM 1 FROM public.election x
    WHERE x.id IN (SELECT public.election_family(p_election_id))
    ORDER BY x.id FOR UPDATE;
  SELECT x.id, x.status, x.is_pilot, x.records_removed_at INTO e
    FROM public.election x WHERE x.id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'election % is not due for removal', p_election_id USING ERRCODE = 'EL011';
  END IF;
  SELECT r.final_at, r.settled, r.complaint_open INTO f
    FROM public.election_final_result(p_election_id) r;
  IF e.status <> 'RESULTS_DECLARED'
     OR f.settled IS NOT TRUE
     OR (f.final_at < now() - interval '7 days') IS NOT TRUE
     OR f.complaint_open IS NOT FALSE
     OR e.records_removed_at IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.election_turnout t WHERE t.election_id = e.id) THEN
    RAISE EXCEPTION 'election % is not due for removal', p_election_id USING ERRCODE = 'EL011';
  END IF;

  -- 1. What is kept: each contested position's totals (the positions with paper totals: EL010
  --    let the election be tallied only with every contested position's confirmed), and at a
  --    pilot whether online and paper put the same candidates first (Q27), when the online
  --    totals are confirmed.
  INSERT INTO public.position_totals (position_id, election_id, paper_ballots, paper_abstentions,
                                      paper_spoilt, online_ballots, online_abstentions,
                                      online_agrees)
  SELECT p.id, p.election_id, pt.ballots, pt.abstentions, pt.spoilt,
         CASE WHEN ot.confirmed THEN ot.ballots END,
         CASE WHEN ot.confirmed THEN ot.abstentions END,
         CASE WHEN e.is_pilot AND ot.confirmed THEN
           (SELECT array_agg(t.candidate_id ORDER BY t.candidate_id) FROM public.paper_tally t
             WHERE t.position_id = p.id AND t.line = 'CANDIDATE'
               AND t.votes = (SELECT max(u.votes) FROM public.paper_tally u
                               WHERE u.position_id = p.id AND u.line = 'CANDIDATE'))
           IS NOT DISTINCT FROM
           (SELECT array_agg(t.candidate_id ORDER BY t.candidate_id) FROM public.online_tally t
             WHERE t.position_id = p.id AND t.line = 'CANDIDATE'
               AND t.votes = (SELECT max(u.votes) FROM public.online_tally u
                               WHERE u.position_id = p.id AND u.line = 'CANDIDATE'))
         END
    FROM public.position p
    CROSS JOIN LATERAL (
      SELECT count(*) AS lines,
             coalesce(sum(t.votes), 0)::integer AS ballots,
             coalesce(sum(t.votes) FILTER (WHERE t.line = 'ABSTAIN'), 0)::integer AS abstentions,
             coalesce(sum(t.votes) FILTER (WHERE t.line = 'SPOILT'), 0)::integer AS spoilt
        FROM public.paper_tally t WHERE t.position_id = p.id) pt
    CROSS JOIN LATERAL (
      SELECT coalesce(count(*) > 0 AND bool_and(t.confirmed_at IS NOT NULL), false) AS confirmed,
             coalesce(sum(t.votes), 0)::integer AS ballots,
             coalesce(sum(t.votes) FILTER (WHERE t.line = 'ABSTAIN'), 0)::integer AS abstentions
        FROM public.online_tally t WHERE t.position_id = p.id) ot
   WHERE p.election_id = e.id AND pt.lines > 0;
  GET DIAGNOSTICS v_positions = ROW_COUNT;

  -- 2. Who could vote and who voted (D51), and the member in the audit entries about them.
  DELETE FROM public.pilot_paper_checkin WHERE election_id = e.id;
  GET DIAGNOSTICS v_checkins = ROW_COUNT;
  DELETE FROM public.voter_participation WHERE election_id = e.id;
  GET DIAGNOSTICS v_participation = ROW_COUNT;
  DELETE FROM public.electorate_entry WHERE election_id = e.id;
  GET DIAGNOSTICS v_electorate = ROW_COUNT;
  -- Who signed the list check, and who it removed, go with the electorate (D62, #139). A
  -- department period confirmed on it stays CONFIRMED, unlinked from who signed (#171).
  UPDATE public.department_membership SET confirmed_in_election_id = NULL
   WHERE confirmed_in_election_id = e.id;
  GET DIAGNOSTICS v_roster = ROW_COUNT;
  DELETE FROM public.election_list_removal WHERE election_id = e.id;
  GET DIAGNOSTICS v_list_removals = ROW_COUNT;
  DELETE FROM public.election_list_check WHERE election_id = e.id;
  UPDATE public.audit_entry
     SET after = after - 'memberId', redacted_at = now()
   WHERE entity_type = 'election' AND entity_id = e.id::text
     AND action IN ('election.check_in', 'election.pilot_paper_check_in', 'election.vote',
                    'election.list_removal');
  -- Who signed includes as what and on what date (D62): out of the check's own entry too.
  UPDATE public.audit_entry
     SET after = after - 'signerRole' - 'signedOn', redacted_at = now()
   WHERE entity_type = 'election' AND entity_id = e.id::text
     AND action = 'election.record_list_check';

  -- 3. Every per-candidate count (D52, D72): the candidate lines, a pilot's online result in
  --    full, and the votes in the paper totals' audit entries. Online totals' entries hold only
  --    the ballots they account for (§7.9).
  DELETE FROM public.paper_tally WHERE election_id = e.id AND line = 'CANDIDATE';
  DELETE FROM public.online_tally WHERE election_id = e.id AND (e.is_pilot OR line = 'CANDIDATE');
  UPDATE public.audit_entry
     SET before = before - 'votes', after = after - 'votes', redacted_at = now()
   WHERE entity_type = 'election' AND entity_id = e.id::text
     AND action = 'election.enter_paper_tally';

  -- 4. The ballots, or the means to count them per candidate (D52, ADR 0004 §7).
  DELETE FROM public.ballot WHERE election_id = e.id;
  GET DIAGNOSTICS v_ballots = ROW_COUNT;
  DELETE FROM public.ballot_cast WHERE election_id = e.id;

  -- 5. Done, once.
  UPDATE public.election
     SET records_removed_at = now(), updated_at = now(), version = version + 1
   WHERE id = e.id;
  INSERT INTO public.audit_entry (actor_type, action, entity_type, entity_id, after)
  VALUES ('SYSTEM', 'election.remove_records', 'election', e.id::text,
          jsonb_build_object('positions', v_positions, 'electorate', v_electorate,
                             'participation', v_participation, 'paperCheckIns', v_checkins,
                             'ballots', v_ballots, 'listRemovals', v_list_removals,
                             'rosterConfirmations', v_roster));
END $$;
