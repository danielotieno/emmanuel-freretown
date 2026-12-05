-- Removal after the result, and complaints (#121): exactly as in
-- docs/architecture/database-design.md §7.10 (D51, D52, D53, D74, ADR 0004 §7).
-- New refusal: SQLSTATE EL011, the election is not due for that removal.
--
-- Every function and trigger is SET search_path = pg_catalog, pg_temp with tables
-- schema-qualified, so a temporary table can't stand in for a real one. The removal functions
-- are SECURITY DEFINER, owned by app_owner, and check what is due themselves from dates the
-- application can't set, as redact_expired_registration does (BR-14). Each takes the election
-- row's lock first and checks after it, so a complaint recorded at the same moment either holds
-- the removal or waits for it.

-- ---------------------------------------------------------------- one week (D51, D52)
CREATE FUNCTION public.remove_election_records(p_election_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  v_positions integer;
  v_checkins integer;
  v_participation integer;
  v_electorate integer;
  v_ballots integer;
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
  UPDATE public.audit_entry
     SET after = after - 'memberId', redacted_at = now()
   WHERE entity_type = 'election' AND entity_id = e.id::text
     AND action IN ('election.check_in', 'election.pilot_paper_check_in', 'election.vote');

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
                             'ballots', v_ballots));
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- two weeks (D52)
CREATE FUNCTION public.remove_election_nominations(p_election_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  v_removed integer;
  v_kept integer;
BEGIN
  SELECT x.id, x.status, x.results_declared_at, x.records_removed_at, x.nominations_removed_at
    INTO e FROM public.election x WHERE x.id = p_election_id FOR UPDATE;
  IF NOT FOUND OR e.status <> 'RESULTS_DECLARED'
     OR NOT (e.results_declared_at < now() - interval '14 days')
     OR e.records_removed_at IS NULL
     OR e.nominations_removed_at IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.election_complaint c
                 WHERE c.election_id = e.id AND c.settled_at IS NULL) THEN
    RAISE EXCEPTION 'election % is not due for removal', p_election_id USING ERRCODE = 'EL011';
  END IF;

  -- First, so that candidate_guard lets an elected candidate's nominator and seconder go.
  UPDATE public.election
     SET nominations_removed_at = now(), updated_at = now(), version = version + 1
   WHERE id = e.id;

  -- Unsuccessful and withdrawn candidates, with the values of the audit entries about them.
  UPDATE public.audit_entry
     SET before = NULL, after = NULL, redacted_at = now()
   WHERE entity_type = 'candidate'
     AND entity_id IN (SELECT c.id::text FROM public.candidate c
                        WHERE c.election_id = e.id AND c.status IN ('NOT_ELECTED', 'WITHDRAWN'));
  DELETE FROM public.candidate WHERE election_id = e.id AND status IN ('NOT_ELECTED', 'WITHDRAWN');
  GET DIAGNOSTICS v_removed = ROW_COUNT;

  -- Who was elected is kept (D52), and a pilot's tied candidates, so that its result still reads
  -- as a tie; without who nominated and seconded them. (An official election's tie never gets
  -- here: its records wait for the re-run.)
  UPDATE public.audit_entry
     SET before = before - ARRAY['nominatedByMemberId', 'secondedByMemberId'],
         after = after - ARRAY['nominatedByMemberId', 'secondedByMemberId'],
         redacted_at = now()
   WHERE entity_type = 'candidate' AND action = 'candidate.nominate'
     AND entity_id IN (SELECT c.id::text FROM public.candidate c
                        WHERE c.election_id = e.id AND c.status IN ('ELECTED', 'TIED'));
  UPDATE public.candidate
     SET nominated_by_member_id = NULL, seconded_by_member_id = NULL
   WHERE election_id = e.id AND status IN ('ELECTED', 'TIED');
  GET DIAGNOSTICS v_kept = ROW_COUNT;

  INSERT INTO public.audit_entry (actor_type, action, entity_type, entity_id, after)
  VALUES ('SYSTEM', 'election.remove_nominations', 'election', e.id::text,
          jsonb_build_object('removed', v_removed, 'kept', v_kept));
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- candidate_guard
-- As in 0018, with one exception: an elected (or a pilot's tied) candidate's nominator and
-- seconder are cleared, both at once and nothing else, once its election's nominations are
-- removed (D52).
-- app_runtime can't do it anyway: it may update only a candidate's status, updated_at, version.
CREATE OR REPLACE FUNCTION public.candidate_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_election uuid;
  v_round uuid;
  v_status text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT p.election_id, e.round_id, e.status INTO v_election, v_round, v_status
      FROM public.position p JOIN public.election e ON e.id = p.election_id
     WHERE p.id = NEW.position_id
       FOR SHARE OF e;
    IF NOT FOUND THEN
      RETURN NEW;   -- the foreign key refuses it
    END IF;
    NEW.election_id := v_election;
    NEW.round_id := v_round;
    IF v_status <> 'NOMINATIONS_OPEN' OR NEW.status NOT IN ('NOMINATED','ACCEPTED') THEN
      RAISE EXCEPTION 'nominations are entered only while nominations are open' USING ERRCODE = 'EL001';
    END IF;
  ELSE
    IF OLD.status IN ('ELECTED', 'TIED') AND NEW.status = OLD.status
       AND OLD.nominated_by_member_id IS NOT NULL
       AND NEW.nominated_by_member_id IS NULL AND NEW.seconded_by_member_id IS NULL
       AND NEW.position_id IS NOT DISTINCT FROM OLD.position_id
       AND NEW.election_id IS NOT DISTINCT FROM OLD.election_id
       AND NEW.round_id IS NOT DISTINCT FROM OLD.round_id
       AND NEW.member_id IS NOT DISTINCT FROM OLD.member_id
       AND NEW.source IS NOT DISTINCT FROM OLD.source
       AND NEW.entered_by_user_id IS NOT DISTINCT FROM OLD.entered_by_user_id
       AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
       AND EXISTS (SELECT 1 FROM public.election e
                    WHERE e.id = OLD.election_id AND e.nominations_removed_at IS NOT NULL) THEN
      RETURN NEW;
    END IF;
    IF NEW.position_id IS DISTINCT FROM OLD.position_id
       OR NEW.election_id IS DISTINCT FROM OLD.election_id
       OR NEW.round_id IS DISTINCT FROM OLD.round_id
       OR NEW.member_id IS DISTINCT FROM OLD.member_id
       OR NEW.source IS DISTINCT FROM OLD.source
       OR NEW.nominated_by_member_id IS DISTINCT FROM OLD.nominated_by_member_id
       OR NEW.seconded_by_member_id IS DISTINCT FROM OLD.seconded_by_member_id
       OR NEW.entered_by_user_id IS DISTINCT FROM OLD.entered_by_user_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'a nomination''s details never change' USING ERRCODE = 'EL001';
    END IF;
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
    SELECT e.status INTO v_status FROM public.election e WHERE e.id = NEW.election_id FOR SHARE;
    IF NOT (
         (v_status = 'NOMINATIONS_OPEN'
          AND ((OLD.status = 'NOMINATED' AND NEW.status IN ('ACCEPTED','WITHDRAWN'))
               OR (OLD.status = 'ACCEPTED' AND NEW.status = 'WITHDRAWN')))
      OR (v_status IN ('TALLIED','RESULTS_DECLARED')
          AND ((OLD.status = 'ACCEPTED' AND NEW.status IN ('TIED','ELECTED','NOT_ELECTED'))
               OR (OLD.status = 'TIED' AND NEW.status IN ('ELECTED','NOT_ELECTED'))))
    ) THEN
      RAISE EXCEPTION 'this change of candidacy is not allowed now' USING ERRCODE = 'EL001';
    END IF;
  END IF;

  IF NEW.status IN ('NOMINATED','ACCEPTED','TIED','ELECTED') THEN
    PERFORM 1 FROM public.member m WHERE m.id = NEW.member_id FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM public.role_assignment r
                WHERE r.member_id = NEW.member_id
                  AND r.role = 'ELECTION_COMMITTEE_MEMBER'
                  AND r.revoked_at IS NULL) THEN
      RAISE EXCEPTION 'an election committee member cannot be a candidate' USING ERRCODE = 'EL002';
    END IF;
    IF NEW.round_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM public.office_holder o
          WHERE o.round_id = NEW.round_id AND o.member_id = NEW.member_id
            AND o.election_id <> NEW.election_id) THEN
      RAISE EXCEPTION 'already elected in this round' USING ERRCODE = 'EL003';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- online_tally_guard
-- As in 0026, and nothing once the election's records are removed: a pilot's online result is
-- removed in full (D52), and must not be entered again.
CREATE OR REPLACE FUNCTION public.online_tally_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
BEGIN
  SELECT x.status, x.is_pilot, x.online_voting, x.ballots_shuffled_at, x.records_removed_at INTO e
    FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
  IF NOT FOUND OR NOT e.online_voting OR e.ballots_shuffled_at IS NULL
     OR e.status IS DISTINCT FROM (CASE WHEN e.is_pilot THEN 'RESULTS_DECLARED' ELSE 'VOTING_CLOSED' END) THEN
    RAISE EXCEPTION 'online totals are entered after the shuffle; at a pilot, after its paper result' USING ERRCODE = 'EL001';
  END IF;
  IF e.records_removed_at IS NOT NULL THEN
    RAISE EXCEPTION 'the election''s per-candidate counts are removed' USING ERRCODE = 'EL001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.confirmed_at IS NOT NULL OR NEW.confirmed_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'a new online total is not confirmed' USING ERRCODE = 'EL001';
    END IF;
    IF (SELECT count(*) FROM public.candidate c
         WHERE c.position_id = NEW.position_id
           AND c.status IN ('ACCEPTED','TIED','ELECTED','NOT_ELECTED')) < 2 THEN
      RAISE EXCEPTION 'an unopposed position has no tally' USING ERRCODE = 'EL001';
    END IF;
    IF NEW.line = 'CANDIDATE' AND NOT EXISTS (
         SELECT 1 FROM public.candidate c
          WHERE c.id = NEW.candidate_id AND c.position_id = NEW.position_id
            AND c.status IN ('ACCEPTED','TIED','ELECTED','NOT_ELECTED')) THEN
      RAISE EXCEPTION 'a tally line is for a standing candidate of the position' USING ERRCODE = 'EL001';
    END IF;
    NEW.entered_at := now();
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.election_id IS DISTINCT FROM OLD.election_id
     OR NEW.position_id IS DISTINCT FROM OLD.position_id
     OR NEW.line IS DISTINCT FROM OLD.line
     OR NEW.candidate_id IS DISTINCT FROM OLD.candidate_id THEN
    RAISE EXCEPTION 'a tally line''s position and candidate never change' USING ERRCODE = 'EL001';
  END IF;
  IF OLD.confirmed_at IS NOT NULL THEN
    RAISE EXCEPTION 'confirmed online totals are final' USING ERRCODE = 'EL001';
  END IF;
  IF NEW.confirmed_by_user_id IS NOT NULL THEN
    IF NEW.votes IS DISTINCT FROM OLD.votes
       OR NEW.entered_by_user_id IS DISTINCT FROM OLD.entered_by_user_id THEN
      RAISE EXCEPTION 'confirming an online total changes nothing else' USING ERRCODE = 'EL001';
    END IF;
    NEW.entered_at := OLD.entered_at;
    NEW.confirmed_at := now();
  ELSE
    NEW.entered_at := now();
    NEW.confirmed_at := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- export_ballots
-- As in 0026, and refused once the election's records are removed: the ballots are gone
-- (ADR 0004 §7), and an empty export must not look like an election nobody voted in online.
-- CREATE OR REPLACE keeps its grants.
CREATE OR REPLACE FUNCTION public.export_ballots(p_election_id uuid, p_actor_user_id text,
                                                 p_request_id text DEFAULT NULL)
RETURNS TABLE (public_key bytea, ciphertext bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_key bytea;
  v_pilot boolean;
  v_status text;
  v_removed timestamptz;
  v_count integer;
BEGIN
  SELECT x.public_key, x.is_pilot, x.status, x.records_removed_at
    INTO v_key, v_pilot, v_status, v_removed FROM public.election x
   WHERE x.id = p_election_id AND x.ballots_shuffled_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the ballots are not shuffled yet' USING ERRCODE = 'EL006';
  END IF;
  IF v_pilot AND v_status <> 'RESULTS_DECLARED' THEN
    RAISE EXCEPTION 'a pilot''s ballots are sealed until its paper result is declared' USING ERRCODE = 'EL001';
  END IF;
  IF v_removed IS NOT NULL THEN
    RAISE EXCEPTION 'the election''s ballots are removed' USING ERRCODE = 'EL001';
  END IF;
  SELECT count(*)::integer INTO v_count FROM public.ballot b WHERE b.election_id = p_election_id;
  INSERT INTO public.audit_entry (actor_type, actor_id, action, entity_type, entity_id, after,
                                  request_id)
  VALUES ('STAFF', p_actor_user_id, 'election.export_ballots', 'election', p_election_id::text,
          jsonb_build_object('ballots', v_count), p_request_id);
  RETURN QUERY
    SELECT v_key, b.ciphertext FROM public.ballot b
     WHERE b.election_id = p_election_id
     ORDER BY b.ctid;
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- election_complaint (D53, D74)
-- * Recorded as open only while the election is RESULTS_DECLARED and its nominations aren't
--   removed yet; opened_at is the database clock. At most one open (election_complaint_open_uq).
-- * Settled once, never reopened; settled_at is the database clock; nothing else changes.
-- * The election row is read FOR SHARE, so a complaint and a removal of the same election queue.
CREATE FUNCTION public.election_complaint_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT x.status, x.nominations_removed_at INTO e
      FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
    IF NOT FOUND THEN
      RETURN NEW;   -- the foreign key refuses it
    END IF;
    IF e.status <> 'RESULTS_DECLARED' OR e.nominations_removed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a complaint is recorded after the results are declared, before their records are removed' USING ERRCODE = 'EL001';
    END IF;
    IF NEW.settled_at IS NOT NULL OR NEW.settled_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'a new complaint is open' USING ERRCODE = 'EL001';
    END IF;
    NEW.opened_at := now();
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.election_id IS DISTINCT FROM OLD.election_id
     OR NEW.opened_by_user_id IS DISTINCT FROM OLD.opened_by_user_id
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR OLD.settled_at IS NOT NULL
     OR NEW.settled_by_user_id IS NULL THEN
    RAISE EXCEPTION 'a complaint is settled once, and nothing else about it changes' USING ERRCODE = 'EL001';
  END IF;
  NEW.settled_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER election_complaint_guard
  BEFORE INSERT OR UPDATE ON public.election_complaint
  FOR EACH ROW EXECUTE FUNCTION public.election_complaint_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- privileges (§7.10)
-- position_totals: written only by remove_election_records(). app_runtime's UPDATE on election
-- stays the columns of §7.3 and §7.9, so it can't set the two removal times.
GRANT SELECT ON position_totals TO app_runtime, readonly_ops;
--> statement-breakpoint
GRANT SELECT, INSERT ON election_complaint TO app_runtime;
--> statement-breakpoint
GRANT UPDATE (settled_by_user_id, settled_at) ON election_complaint TO app_runtime;
--> statement-breakpoint
GRANT SELECT ON election_complaint TO readonly_ops;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.remove_election_records(uuid),
                       public.remove_election_nominations(uuid),
                       public.election_complaint_guard() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.remove_election_records(uuid),
                          public.remove_election_nominations(uuid) TO app_runtime;
