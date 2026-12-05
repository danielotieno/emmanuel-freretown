-- Election safeguards (#139, D58, D62): exactly as in docs/architecture/database-design.md §7.11.
-- New refusals: EL012 (nominations can't close before the list check), EL013 (a phone change
-- needs a second staff user's approval) and EL014 (the requester can't approve their own).
--
-- Every function and trigger is SET search_path = pg_catalog, pg_temp with tables
-- schema-qualified, so a temporary table can't stand in for a real one.

-- ---------------------------------------------------------------- who is eligible (§7.6)
-- As in migration 0020, and leaving out a member the list check removed (D58, D54).
CREATE OR REPLACE FUNCTION public.electorate_members(p_election_id uuid)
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
     AND NOT EXISTS (SELECT 1 FROM public.election_list_removal r
                      WHERE r.election_id = e.id AND r.member_id = m.id)
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------- the hold (D58)
-- True while an election that counts the member is between nominations open and voting closed:
-- as at the moment its nominations opened (D54), from electorate_members while they are open
-- and from the frozen electorate after.
CREATE FUNCTION public.phone_change_needs_approval(p_member_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.election e
     WHERE (e.status = 'NOMINATIONS_OPEN'
            AND EXISTS (SELECT 1 FROM public.electorate_members(e.id) x
                         WHERE x.member_id = p_member_id))
        OR (e.status IN ('NOMINATIONS_CLOSED', 'VOTING_OPEN')
            AND EXISTS (SELECT 1 FROM public.electorate_entry ee
                         WHERE ee.election_id = e.id AND ee.member_id = p_member_id)))
$$;
--> statement-breakpoint

-- A request is PENDING when made and decided once. Approved only by someone other than its
-- requester (EL014); the decision clears the number asked for. Times are the database clock's.
CREATE FUNCTION public.phone_change_request_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' OR NEW.decided_at IS NOT NULL OR NEW.decided_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'a new phone change request is pending' USING ERRCODE = 'EL001';
    END IF;
    NEW.requested_at := now();
    RETURN NEW;
  END IF;

  IF OLD.status <> 'PENDING'
     OR NEW.status NOT IN ('APPROVED', 'REJECTED', 'WITHDRAWN')
     OR NEW.decided_by_user_id IS NULL
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.member_id IS DISTINCT FROM OLD.member_id
     OR NEW.remove_phone IS DISTINCT FROM OLD.remove_phone
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
     OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
    RAISE EXCEPTION 'a phone change request is decided once, and nothing else about it changes' USING ERRCODE = 'EL001';
  END IF;
  IF NEW.status = 'APPROVED' AND NEW.decided_by_user_id = OLD.requested_by_user_id THEN
    RAISE EXCEPTION 'a phone change is approved by another staff user' USING ERRCODE = 'EL014';
  END IF;
  NEW.phone_e164 := NULL;
  NEW.decided_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER phone_change_request_guard
  BEFORE INSERT OR UPDATE ON public.phone_change_request
  FOR EACH ROW EXECUTE FUNCTION public.phone_change_request_guard();
--> statement-breakpoint

-- While the hold applies, a member's phone changes only in the transaction that approved a
-- request for them. A record that is, or becomes, deceased or transferred out is exempt: that
-- member can't vote (D71), and D45's removal clears their phone.
CREATE FUNCTION public.member_phone_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status IN ('ACTIVE', 'INACTIVE') AND NEW.status IN ('ACTIVE', 'INACTIVE')
     AND public.phone_change_needs_approval(OLD.id)
     AND NOT EXISTS (SELECT 1 FROM public.phone_change_request r
                      WHERE r.member_id = OLD.id AND r.status = 'APPROVED'
                        AND r.decided_at = now()) THEN
    RAISE EXCEPTION 'this member counts in an election under way: a second staff user approves a phone change' USING ERRCODE = 'EL013';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER member_phone_guard
  BEFORE UPDATE OF phone_e164 ON public.member
  FOR EACH ROW
  WHEN (OLD.phone_e164 IS DISTINCT FROM NEW.phone_e164)
  EXECUTE FUNCTION public.member_phone_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- the list check (D58, D62)
-- Recorded once, while nominations are open, in an HBC or department election. The signer's
-- role fits the scope (D62); the date signed is from the day nominations opened to today,
-- Nairobi time.
CREATE FUNCTION public.election_list_check_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
BEGIN
  SELECT x.status, x.scope_type, x.nominations_opened_at INTO e
    FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN NEW;   -- the foreign key refuses it
  END IF;
  IF e.status <> 'NOMINATIONS_OPEN' OR e.scope_type NOT IN ('HBC', 'DEPARTMENT') THEN
    RAISE EXCEPTION 'a list check is recorded while an HBC or department election''s nominations are open' USING ERRCODE = 'EL001';
  END IF;
  IF NOT (CASE e.scope_type
            WHEN 'HBC' THEN NEW.signer_role IN ('HBC_CHAIR', 'ALL_HBC_CHAIR', 'COMMITTEE_MEMBER')
            ELSE NEW.signer_role IN ('DEPARTMENT_LEADER', 'PATRON_OR_MATRON', 'COMMITTEE_MEMBER')
          END) THEN
    RAISE EXCEPTION 'the signer''s role does not fit the election' USING ERRCODE = '23514';
  END IF;
  IF NEW.signed_on < (e.nominations_opened_at AT TIME ZONE 'Africa/Nairobi')::date
     OR NEW.signed_on > (now() AT TIME ZONE 'Africa/Nairobi')::date THEN
    RAISE EXCEPTION 'the list is signed between nominations opening and today' USING ERRCODE = '23514';
  END IF;
  NEW.recorded_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER election_list_check_guard
  BEFORE INSERT ON public.election_list_check
  FOR EACH ROW EXECUTE FUNCTION public.election_list_check_guard();
--> statement-breakpoint

-- A removal goes in with its list check, in the same transaction, while nominations are open,
-- and only of someone on the list.
CREATE FUNCTION public.election_list_removal_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.election x
    WHERE x.id = NEW.election_id AND x.status = 'NOMINATIONS_OPEN' FOR SHARE;
  IF NOT FOUND
     OR NOT EXISTS (SELECT 1 FROM public.election_list_check c
                     WHERE c.election_id = NEW.election_id AND c.recorded_at = now())
     OR NOT EXISTS (SELECT 1 FROM public.electorate_members(NEW.election_id) m
                     WHERE m.member_id = NEW.member_id) THEN
    RAISE EXCEPTION 'a removal is recorded with its list check, of someone on the list' USING ERRCODE = 'EL001';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER election_list_removal_guard
  BEFORE INSERT ON public.election_list_removal
  FOR EACH ROW EXECUTE FUNCTION public.election_list_removal_guard();
--> statement-breakpoint

-- Nominations close in an HBC or department election only after its list check (D58).
CREATE FUNCTION public.election_list_check_required()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.election_list_check c WHERE c.election_id = NEW.id) THEN
    RAISE EXCEPTION 'nominations close after the list check is recorded' USING ERRCODE = 'EL012';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER election_list_check_required
  BEFORE UPDATE OF status ON public.election
  FOR EACH ROW
  WHEN (OLD.status = 'NOMINATIONS_OPEN' AND NEW.status = 'NOMINATIONS_CLOSED'
        AND NEW.scope_type IN ('HBC', 'DEPARTMENT'))
  EXECUTE FUNCTION public.election_list_check_required();
--> statement-breakpoint

-- ---------------------------------------------------------------- removal (§7.10)
-- As in migration 0029, and removing the list check and its removals with the electorate (D62).
CREATE OR REPLACE FUNCTION public.remove_election_records(p_election_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  v_positions integer;
  v_checkins integer;
  v_participation integer;
  v_electorate integer;
  v_ballots integer;
  v_list_removals integer;
BEGIN
  SELECT x.id, x.status, x.is_pilot, x.results_declared_at, x.records_removed_at INTO e
    FROM public.election x WHERE x.id = p_election_id FOR UPDATE;
  IF NOT FOUND OR e.status <> 'RESULTS_DECLARED'
     OR NOT (e.results_declared_at < now() - interval '7 days')
     OR e.records_removed_at IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM public.election_turnout t WHERE t.election_id = e.id)
     OR EXISTS (SELECT 1 FROM public.election_complaint c
                 WHERE c.election_id = e.id AND c.settled_at IS NULL)
     -- An official election's tie waits for its re-run, from whose result D51 counts. A pilot's
     -- tie was settled on paper (the paper result is official), so its declared result is final.
     OR (NOT e.is_pilot
         AND EXISTS (SELECT 1 FROM public.candidate c WHERE c.election_id = e.id AND c.status = 'TIED')) THEN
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
  -- Who signed the list check, and who it removed, go with the electorate (D62, #139).
  DELETE FROM public.election_list_removal WHERE election_id = e.id;
  GET DIAGNOSTICS v_list_removals = ROW_COUNT;
  DELETE FROM public.election_list_check WHERE election_id = e.id;
  UPDATE public.audit_entry
     SET after = after - 'memberId', redacted_at = now()
   WHERE entity_type = 'election' AND entity_id = e.id::text
     AND action IN ('election.check_in', 'election.pilot_paper_check_in', 'election.vote',
                    'election.list_removal');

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
                             'ballots', v_ballots, 'listRemovals', v_list_removals));
END $$;
--> statement-breakpoint


-- ---------------------------------------------------------------- privileges (§7.11)
GRANT SELECT, INSERT ON phone_change_request TO app_runtime;
--> statement-breakpoint
GRANT UPDATE (status, phone_e164, decided_by_user_id, decided_at) ON phone_change_request TO app_runtime;
--> statement-breakpoint
GRANT SELECT ON phone_change_request TO readonly_ops;
--> statement-breakpoint
GRANT SELECT, INSERT ON election_list_check, election_list_removal TO app_runtime;
--> statement-breakpoint
GRANT SELECT ON election_list_check, election_list_removal TO readonly_ops;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.phone_change_needs_approval(uuid),
                       public.phone_change_request_guard(),
                       public.member_phone_guard(),
                       public.election_list_check_guard(),
                       public.election_list_removal_guard(),
                       public.election_list_check_required() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.phone_change_needs_approval(uuid) TO app_runtime, readonly_ops;
