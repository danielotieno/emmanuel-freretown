-- Re-runs and office holders (#228, D77): exactly as in docs/architecture/database-design.md
-- §7.13. New refusal: SQLSTATE EL016, a re-run's voting can't open on the day it was created.
--
-- Every function and trigger is SET search_path = pg_catalog, pg_temp with tables
-- schema-qualified, so a temporary table can't stand in for a real one. CREATE OR REPLACE keeps
-- each replaced function's grants and triggers.

-- ---------------------------------------------------------------- election
-- election_guard as in 0026, with:
-- * A re-run (kind RERUN) is inserted only for an official election in RESULTS_DECLARED, in its
--   round and scope, for a position of it with two or more TIED candidates.
-- * Kind, parent and re-run position never change.
-- * A re-run's voting window can't open on the Nairobi day it was created (EL016, ADR 0004 §1).
CREATE OR REPLACE FUNCTION public.election_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_order text[] := ARRAY['DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED','VOTING_OPEN',
                          'VOTING_CLOSED','TALLIED','RESULTS_DECLARED'];
  v_parent record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.public_key IS NOT NULL OR NEW.key_confirmed_at IS NOT NULL
       OR NEW.key_confirmed_by_user_id IS NOT NULL OR NEW.ballots_shuffled_at IS NOT NULL
       OR NEW.key_destroyed_at IS NOT NULL OR NEW.key_destroyed_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'a new election starts as DRAFT, with no key' USING ERRCODE = 'EL001';
    END IF;
    IF NEW.kind = 'RERUN' THEN
      SELECT x.status, x.is_pilot, x.round_id, x.scope_type, x.hbc_id, x.department_id
        INTO v_parent
        FROM public.election x WHERE x.id = NEW.parent_election_id FOR SHARE;
      IF FOUND AND (v_parent.status <> 'RESULTS_DECLARED' OR v_parent.is_pilot
                    OR NEW.round_id IS DISTINCT FROM v_parent.round_id
                    OR NEW.scope_type IS DISTINCT FROM v_parent.scope_type
                    OR NEW.hbc_id IS DISTINCT FROM v_parent.hbc_id
                    OR NEW.department_id IS DISTINCT FROM v_parent.department_id
                    OR (SELECT count(*) FROM public.candidate c
                         WHERE c.position_id = NEW.rerun_position_id
                           AND c.election_id = NEW.parent_election_id
                           AND c.status = 'TIED') < 2) THEN
        RAISE EXCEPTION 'a re-run decides a tied position of a declared official election, in its round and scope' USING ERRCODE = 'EL001';
      END IF;
    END IF;
    NEW.nominations_opened_at := NULL;
    NEW.nominations_closed_at := NULL;
    NEW.voting_closed_at := NULL;
    NEW.results_declared_at := NULL;
    -- EL016 counts from the re-run's creation, so the database's clock sets it, not the caller.
    IF NEW.kind = 'RERUN' THEN
      NEW.created_at := now();
    END IF;
    IF NEW.kind = 'RERUN' AND NEW.voting_opens_at IS NOT NULL
       AND (NEW.voting_opens_at AT TIME ZONE 'Africa/Nairobi')::date
           <= (NEW.created_at AT TIME ZONE 'Africa/Nairobi')::date THEN
      RAISE EXCEPTION 'a re-run votes on a later day than it is created' USING ERRCODE = 'EL016';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.round_id IS DISTINCT FROM OLD.round_id
     OR NEW.is_pilot IS DISTINCT FROM OLD.is_pilot
     OR NEW.scope_type IS DISTINCT FROM OLD.scope_type
     OR NEW.hbc_id IS DISTINCT FROM OLD.hbc_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.parent_election_id IS DISTINCT FROM OLD.parent_election_id
     OR NEW.rerun_position_id IS DISTINCT FROM OLD.rerun_position_id
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'an election''s round, scope, kind and creator never change' USING ERRCODE = 'EL001';
  END IF;

  -- Only this trigger sets the transition times.
  NEW.nominations_opened_at := OLD.nominations_opened_at;
  NEW.nominations_closed_at := OLD.nominations_closed_at;
  NEW.voting_closed_at := OLD.voting_closed_at;
  NEW.results_declared_at := OLD.results_declared_at;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF array_position(v_order, NEW.status) IS DISTINCT FROM array_position(v_order, OLD.status) + 1 THEN
      RAISE EXCEPTION 'an election moves one step forward at a time' USING ERRCODE = 'EL001';
    END IF;
    IF NEW.status = 'NOMINATIONS_OPEN' THEN
      NEW.nominations_opened_at := now();
    ELSIF NEW.status = 'NOMINATIONS_CLOSED' THEN
      IF EXISTS (SELECT 1 FROM public.candidate c
                  WHERE c.election_id = NEW.id AND c.status = 'NOMINATED') THEN
        RAISE EXCEPTION 'every nomination must be accepted or withdrawn first' USING ERRCODE = 'EL004';
      END IF;
      NEW.nominations_closed_at := now();
    ELSIF NEW.status = 'VOTING_CLOSED' THEN
      NEW.voting_closed_at := now();
    ELSIF NEW.status = 'TALLIED' THEN
      IF NEW.online_voting AND NEW.ballots_shuffled_at IS NULL THEN
        RAISE EXCEPTION 'the ballots are not shuffled yet' USING ERRCODE = 'EL006';
      END IF;
      -- A position's totals are confirmed when it has lines and none is unconfirmed: the module
      -- confirms a position's lines together.
      IF EXISTS (
           SELECT 1 FROM public.position p
            WHERE p.election_id = NEW.id
              AND (SELECT count(*) FROM public.candidate c
                    WHERE c.position_id = p.id AND c.status = 'ACCEPTED') >= 2
              AND (NOT EXISTS (SELECT 1 FROM public.paper_tally t WHERE t.position_id = p.id)
                   OR EXISTS (SELECT 1 FROM public.paper_tally t
                               WHERE t.position_id = p.id AND t.confirmed_at IS NULL)
                   OR (NOT NEW.is_pilot AND NEW.online_voting
                       AND (NOT EXISTS (SELECT 1 FROM public.online_tally t
                                         WHERE t.position_id = p.id)
                            OR EXISTS (SELECT 1 FROM public.online_tally t
                                        WHERE t.position_id = p.id AND t.confirmed_at IS NULL))))
      ) THEN
        RAISE EXCEPTION 'every contested position''s totals must be confirmed first' USING ERRCODE = 'EL010';
      END IF;
    ELSIF NEW.status = 'RESULTS_DECLARED' THEN
      NEW.results_declared_at := now();
    END IF;
  END IF;

  IF OLD.status NOT IN ('DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED')
     AND (NEW.title IS DISTINCT FROM OLD.title
          OR NEW.online_voting IS DISTINCT FROM OLD.online_voting
          OR NEW.voting_opens_at IS DISTINCT FROM OLD.voting_opens_at
          OR NEW.voting_closes_at IS DISTINCT FROM OLD.voting_closes_at) THEN
    RAISE EXCEPTION 'an election''s details are fixed once voting opens' USING ERRCODE = 'EL001';
  END IF;

  IF NEW.kind = 'RERUN' AND NEW.voting_opens_at IS NOT NULL
     AND NEW.voting_opens_at IS DISTINCT FROM OLD.voting_opens_at
     AND (NEW.voting_opens_at AT TIME ZONE 'Africa/Nairobi')::date
         <= (NEW.created_at AT TIME ZONE 'Africa/Nairobi')::date THEN
    RAISE EXCEPTION 'a re-run votes on a later day than it is created' USING ERRCODE = 'EL016';
  END IF;

  IF NEW.public_key IS DISTINCT FROM OLD.public_key THEN
    IF OLD.status <> 'NOMINATIONS_CLOSED' OR NEW.status <> 'NOMINATIONS_CLOSED' THEN
      RAISE EXCEPTION 'the public key is entered only while nominations are closed' USING ERRCODE = 'EL001';
    END IF;
    NEW.key_confirmed_at := NULL;
    NEW.key_confirmed_by_user_id := NULL;
  ELSIF NEW.key_confirmed_at IS DISTINCT FROM OLD.key_confirmed_at
        OR NEW.key_confirmed_by_user_id IS DISTINCT FROM OLD.key_confirmed_by_user_id THEN
    IF OLD.status <> 'NOMINATIONS_CLOSED' OR NEW.status <> 'NOMINATIONS_CLOSED' THEN
      RAISE EXCEPTION 'the fingerprint is confirmed only while nominations are closed' USING ERRCODE = 'EL001';
    END IF;
    IF NEW.key_confirmed_at IS NOT NULL THEN
      NEW.key_confirmed_at := now();
    END IF;
  END IF;

  IF NEW.ballots_shuffled_at IS DISTINCT FROM OLD.ballots_shuffled_at THEN
    IF OLD.ballots_shuffled_at IS NOT NULL OR NEW.ballots_shuffled_at IS NULL
       OR NEW.status <> 'VOTING_CLOSED' THEN
      RAISE EXCEPTION 'ballots are shuffled once, after voting closes' USING ERRCODE = 'EL006';
    END IF;
    NEW.ballots_shuffled_at := now();
  END IF;

  IF NEW.key_destroyed_at IS DISTINCT FROM OLD.key_destroyed_at
     OR NEW.key_destroyed_by_user_id IS DISTINCT FROM OLD.key_destroyed_by_user_id THEN
    IF OLD.key_destroyed_at IS NOT NULL OR NEW.key_destroyed_by_user_id IS NULL
       OR OLD.status <> 'RESULTS_DECLARED' OR NEW.status <> 'RESULTS_DECLARED' THEN
      RAISE EXCEPTION 'the key''s destruction is recorded once, after the results are declared' USING ERRCODE = 'EL001';
    END IF;
    NEW.key_destroyed_at := now();
  END IF;

  RETURN NEW;
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- position
-- As in 0018, and a re-run has one position, sort order 1, with its tied position's title.
CREATE OR REPLACE FUNCTION public.position_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
BEGIN
  SELECT x.status, x.kind, x.rerun_position_id INTO e
    FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
  IF e.status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'positions are added only to a DRAFT election' USING ERRCODE = 'EL001';
  END IF;
  IF e.kind = 'RERUN'
     AND (NEW.sort_order <> 1
          OR NEW.title IS DISTINCT FROM (SELECT p.title FROM public.position p
                                          WHERE p.id = e.rerun_position_id)) THEN
    RAISE EXCEPTION 'a re-run has one position: the tied one' USING ERRCODE = 'EL001';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- candidate
-- candidate_guard as in 0029, with:
-- * in_rerun comes from the election's kind, and never changes. A re-run's candidate is a member
--   TIED for the re-run's position in the parent, entered ACCEPTED (D77).
-- * A TIED candidate changes only in RESULTS_DECLARED, and only as its re-run says: ELECTED when
--   the member's candidate in the declared re-run is ELECTED; NOT_ELECTED when that one is
--   NOT_ELECTED in the declared re-run, or WITHDRAWN (at once: the candidacy ends, D56).
-- * A re-run's candidate isn't checked against office_holder (EL003): the tied candidacy it
--   continues was, and still holds the member's one candidacy in the round.
CREATE OR REPLACE FUNCTION public.candidate_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_election uuid;
  v_round uuid;
  v_status text;
  v_kind text;
  v_rerun_position uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT p.election_id, e.round_id, e.status, e.kind, e.rerun_position_id
      INTO v_election, v_round, v_status, v_kind, v_rerun_position
      FROM public.position p JOIN public.election e ON e.id = p.election_id
     WHERE p.id = NEW.position_id
       FOR SHARE OF e;
    IF NOT FOUND THEN
      RETURN NEW;   -- the foreign key refuses it
    END IF;
    NEW.election_id := v_election;
    NEW.round_id := v_round;
    NEW.in_rerun := (v_kind = 'RERUN');
    IF v_status <> 'NOMINATIONS_OPEN' OR NEW.status NOT IN ('NOMINATED','ACCEPTED') THEN
      RAISE EXCEPTION 'nominations are entered only while nominations are open' USING ERRCODE = 'EL001';
    END IF;
    IF NEW.in_rerun AND (NEW.status <> 'ACCEPTED' OR NOT EXISTS (
         SELECT 1 FROM public.candidate t
          WHERE t.position_id = v_rerun_position AND t.member_id = NEW.member_id
            AND t.status = 'TIED')) THEN
      RAISE EXCEPTION 'a re-run''s candidates are those who tied' USING ERRCODE = 'EL001';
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
       AND NEW.in_rerun IS NOT DISTINCT FROM OLD.in_rerun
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
       OR NEW.in_rerun IS DISTINCT FROM OLD.in_rerun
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
          AND OLD.status = 'ACCEPTED' AND NEW.status IN ('TIED','ELECTED','NOT_ELECTED'))
      OR (v_status = 'RESULTS_DECLARED' AND OLD.status = 'TIED'
          AND NEW.status IN ('ELECTED','NOT_ELECTED')
          AND EXISTS (
            SELECT 1 FROM public.election r
              JOIN public.candidate rc ON rc.election_id = r.id
             WHERE r.rerun_position_id = OLD.position_id
               AND rc.member_id = OLD.member_id
               AND CASE NEW.status
                     WHEN 'ELECTED' THEN rc.status = 'ELECTED' AND r.status = 'RESULTS_DECLARED'
                     ELSE (rc.status = 'NOT_ELECTED' AND r.status = 'RESULTS_DECLARED')
                          OR rc.status = 'WITHDRAWN'
                   END))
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
    IF NEW.round_id IS NOT NULL AND NOT NEW.in_rerun AND EXISTS (
         SELECT 1 FROM public.office_holder o
          WHERE o.round_id = NEW.round_id AND o.member_id = NEW.member_id
            AND o.election_id <> NEW.election_id) THEN
      RAISE EXCEPTION 'already elected in this round' USING ERRCODE = 'EL003';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- ---------------------------------------------------------------- office holders (D52, D77)
-- Written when a candidate of a regular official election becomes ELECTED: at its declaration
-- (unopposed included, E3) or by its re-run. With the member's name as it is then, so the record
-- outlives D45's removal of the name. Never for a pilot (no round) or a re-run's own candidate.
-- SECURITY DEFINER: app_runtime may only read office_holder.
CREATE FUNCTION public.record_office_holder()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.office_holder (election_id, position_id, round_id, member_id, member_name)
  SELECT NEW.election_id, NEW.position_id, NEW.round_id, NEW.member_id, m.full_name
    FROM public.member m WHERE m.id = NEW.member_id;
  RETURN NULL;
END $$;
--> statement-breakpoint

CREATE TRIGGER candidate_record_office_holder
  AFTER UPDATE OF status ON public.candidate
  FOR EACH ROW
  WHEN (NEW.status = 'ELECTED' AND OLD.status <> 'ELECTED'
        AND NOT NEW.in_rerun AND NEW.round_id IS NOT NULL)
  EXECUTE FUNCTION public.record_office_holder();
--> statement-breakpoint

-- ---------------------------------------------------------------- who is eligible (§7.6)
-- As in 0031, and for a re-run the parent's frozen electorate, member for member (D51, D77):
-- the committee's preview, the phone-change hold and the freeze then all use it.
CREATE OR REPLACE FUNCTION public.electorate_members(p_election_id uuid)
RETURNS TABLE (member_id uuid, remote_allowed boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT ee.member_id, ee.remote_allowed
    FROM public.election e
    JOIN public.electorate_entry ee ON ee.election_id = e.parent_election_id
   WHERE e.id = p_election_id
     AND e.kind = 'RERUN'
     AND e.nominations_opened_at IS NOT NULL
  UNION ALL
  SELECT m.id, m.phone_e164 IS NOT NULL
    FROM public.election e
    JOIN public.member m
      ON m.created_at < e.nominations_opened_at
     AND m.status IN ('ACTIVE', 'INACTIVE')
   WHERE e.id = p_election_id
     AND e.kind = 'REGULAR'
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

-- ---------------------------------------------------------------- the list check (§7.11)
-- As in 0031, and never for a re-run: its electorate is its parent's, already checked (D77).
CREATE OR REPLACE FUNCTION public.election_list_check_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
BEGIN
  SELECT x.status, x.scope_type, x.kind, x.nominations_opened_at INTO e
    FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN NEW;   -- the foreign key refuses it
  END IF;
  IF e.status <> 'NOMINATIONS_OPEN' OR e.scope_type NOT IN ('HBC', 'DEPARTMENT')
     OR e.kind <> 'REGULAR' THEN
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

DROP TRIGGER election_list_check_required ON public.election;
--> statement-breakpoint

CREATE TRIGGER election_list_check_required
  BEFORE UPDATE OF status ON public.election
  FOR EACH ROW
  WHEN (OLD.status = 'NOMINATIONS_OPEN' AND NEW.status = 'NOMINATIONS_CLOSED'
        AND NEW.scope_type IN ('HBC', 'DEPARTMENT') AND NEW.kind = 'REGULAR')
  EXECUTE FUNCTION public.election_list_check_required();
--> statement-breakpoint

-- ---------------------------------------------------------------- the family (D51, D77)
-- An election, its re-runs and theirs: the root first, then each re-run down.
CREATE FUNCTION public.election_family(p_election_id uuid)
RETURNS SETOF uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH RECURSIVE up AS (
    SELECT e.id, e.parent_election_id FROM public.election e WHERE e.id = p_election_id
    UNION ALL
    SELECT e.id, e.parent_election_id
      FROM public.election e JOIN up ON e.id = up.parent_election_id
  ), down AS (
    SELECT up.id FROM up WHERE up.parent_election_id IS NULL
    UNION ALL
    SELECT e.id FROM public.election e JOIN down ON e.parent_election_id = down.id
  )
  SELECT down.id FROM down
$$;
--> statement-breakpoint

-- The family's final result: settled when every election in it is RESULTS_DECLARED and, unless
-- it is a pilot, none of its candidates is TIED (a re-run is due or under way); final_at is then
-- the latest declaration in it. complaint_open: a complaint about any of them is open (D53, D74).
CREATE FUNCTION public.election_final_result(p_election_id uuid)
RETURNS TABLE (final_at timestamptz, settled boolean, complaint_open boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH family AS (SELECT f AS id FROM public.election_family(p_election_id) f)
  SELECT max(e.results_declared_at),
         bool_and(e.status = 'RESULTS_DECLARED')
           AND (bool_and(e.is_pilot)
                OR NOT EXISTS (SELECT 1 FROM public.candidate c
                                WHERE c.election_id IN (SELECT id FROM family)
                                  AND c.status = 'TIED')),
         EXISTS (SELECT 1 FROM public.election_complaint c
                  WHERE c.election_id IN (SELECT id FROM family) AND c.settled_at IS NULL)
    FROM family JOIN public.election e ON e.id = family.id
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------- removal (§7.10)
-- remove_election_records as in 0031, due from the family's final result (D51, D77): settled,
-- more than 7 days ago, no complaint open in the family. Every election of the family is locked
-- first, in id order, so a complaint about any of them and the removal queue.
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

-- remove_election_nominations as in 0029, due from the family's final result: settled, more than
-- 14 days ago, no complaint open in the family, with the family locked first.
CREATE OR REPLACE FUNCTION public.remove_election_nominations(p_election_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  f record;
  v_removed integer;
  v_kept integer;
BEGIN
  PERFORM 1 FROM public.election x
    WHERE x.id IN (SELECT public.election_family(p_election_id))
    ORDER BY x.id FOR UPDATE;
  SELECT x.id, x.status, x.records_removed_at, x.nominations_removed_at INTO e
    FROM public.election x WHERE x.id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'election % is not due for removal', p_election_id USING ERRCODE = 'EL011';
  END IF;
  SELECT r.final_at, r.settled, r.complaint_open INTO f
    FROM public.election_final_result(p_election_id) r;
  IF e.status <> 'RESULTS_DECLARED'
     OR f.settled IS NOT TRUE
     OR (f.final_at < now() - interval '14 days') IS NOT TRUE
     OR f.complaint_open IS NOT FALSE
     OR e.records_removed_at IS NULL
     OR e.nominations_removed_at IS NOT NULL THEN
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
  -- here: its family isn't settled until its re-run decides.)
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

-- ---------------------------------------------------------------- privileges (§7.13)
-- office_holder stays read only to app_runtime (0018): only record_office_holder() writes it.
REVOKE ALL ON FUNCTION public.record_office_holder(),
                       public.election_family(uuid),
                       public.election_final_result(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.election_family(uuid),
                          public.election_final_result(uuid) TO app_runtime, readonly_ops;
