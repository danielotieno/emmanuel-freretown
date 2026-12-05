-- Results (#36): exactly as in docs/architecture/database-design.md §7.9.
-- New refusal: SQLSTATE EL010, the election can't be tallied until every contested position's
-- totals are confirmed.

-- ---------------------------------------------------------------- election
-- election_guard as in 0018, with:
-- * VOTING_CLOSED → TALLIED only when every contested position (two or more ACCEPTED
--   candidates, E3) has its paper totals confirmed and, at an official election with online
--   voting, its online totals too (EL010).
-- * TALLIED → RESULTS_DECLARED sets results_declared_at from the database clock: the final
--   result's date (D51–D53, #121). Nothing else sets it.
-- * The key's destruction is recorded once, only in RESULTS_DECLARED (ADR 0004 §7), at the
--   database clock; election_key_destroyed_needs_key_check needs a key.
CREATE OR REPLACE FUNCTION public.election_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_order text[] := ARRAY['DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED','VOTING_OPEN',
                          'VOTING_CLOSED','TALLIED','RESULTS_DECLARED'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.public_key IS NOT NULL OR NEW.key_confirmed_at IS NOT NULL
       OR NEW.key_confirmed_by_user_id IS NOT NULL OR NEW.ballots_shuffled_at IS NOT NULL
       OR NEW.key_destroyed_at IS NOT NULL OR NEW.key_destroyed_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'a new election starts as DRAFT, with no key' USING ERRCODE = 'EL001';
    END IF;
    NEW.nominations_opened_at := NULL;
    NEW.nominations_closed_at := NULL;
    NEW.voting_closed_at := NULL;
    NEW.results_declared_at := NULL;
    RETURN NEW;
  END IF;

  IF NEW.round_id IS DISTINCT FROM OLD.round_id
     OR NEW.is_pilot IS DISTINCT FROM OLD.is_pilot
     OR NEW.scope_type IS DISTINCT FROM OLD.scope_type
     OR NEW.hbc_id IS DISTINCT FROM OLD.hbc_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'an election''s round, scope and creator never change' USING ERRCODE = 'EL001';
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

-- ---------------------------------------------------------------- the turnout (D53)
-- Written once, in the statement that declares the results, from the frozen electorate,
-- participation and, at a pilot, the paper check-ins after an online vote. Counts only.
-- SECURITY DEFINER: app_runtime may only read election_turnout.
CREATE FUNCTION public.record_turnout()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO public.election_turnout (election_id, eligible, voted_online, voted_manual, voted_both)
  SELECT NEW.id,
         (SELECT count(*)::integer FROM public.electorate_entry ee WHERE ee.election_id = NEW.id),
         (SELECT count(*)::integer FROM public.voter_participation p
           WHERE p.election_id = NEW.id AND p.channel = 'ONLINE'),
         (SELECT count(*)::integer FROM public.voter_participation p
           WHERE p.election_id = NEW.id AND p.channel = 'MANUAL'),
         CASE WHEN NEW.is_pilot
              THEN (SELECT count(*)::integer FROM public.pilot_paper_checkin c
                     WHERE c.election_id = NEW.id) END;
  RETURN NULL;
END $$;
--> statement-breakpoint

CREATE TRIGGER election_record_turnout
  AFTER UPDATE OF status ON public.election
  FOR EACH ROW
  WHEN (OLD.status = 'TALLIED' AND NEW.status = 'RESULTS_DECLARED')
  EXECUTE FUNCTION public.record_turnout();
--> statement-breakpoint

-- ---------------------------------------------------------------- online_tally (ADR 0004 §3)
-- * Only for an election with online voting whose ballots are shuffled: at an official
--   election while VOTING_CLOSED; at a pilot only in RESULTS_DECLARED, after its paper result
--   (D38, invariant 7).
-- * Only for a contested position, and a candidate line only for a standing candidate of it:
--   one not withdrawn (ACCEPTED, or after the declaration TIED, ELECTED or NOT_ELECTED).
-- * A new line is unconfirmed; an unconfirmed line's votes may be entered again; a confirmed
--   line never changes; confirming changes nothing else. Two different officers is the CHECK
--   online_tally_two_officers_check. entered_at and confirmed_at come from the database clock.
CREATE FUNCTION public.online_tally_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
BEGIN
  SELECT x.status, x.is_pilot, x.online_voting, x.ballots_shuffled_at INTO e
    FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
  IF NOT FOUND OR NOT e.online_voting OR e.ballots_shuffled_at IS NULL
     OR e.status IS DISTINCT FROM (CASE WHEN e.is_pilot THEN 'RESULTS_DECLARED' ELSE 'VOTING_CLOSED' END) THEN
    RAISE EXCEPTION 'online totals are entered after the shuffle; at a pilot, after its paper result' USING ERRCODE = 'EL001';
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

CREATE TRIGGER online_tally_guard
  BEFORE INSERT OR UPDATE ON public.online_tally
  FOR EACH ROW EXECUTE FUNCTION public.online_tally_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- export_ballots
-- As in 0018, and at a pilot only once its results are declared (D38, invariant 7), so the
-- offline tally can't run before the paper result. CREATE OR REPLACE keeps its grants.
CREATE OR REPLACE FUNCTION public.export_ballots(p_election_id uuid, p_actor_user_id text,
                                                 p_request_id text DEFAULT NULL)
RETURNS TABLE (public_key bytea, ciphertext bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_key bytea;
  v_pilot boolean;
  v_status text;
  v_count integer;
BEGIN
  SELECT x.public_key, x.is_pilot, x.status INTO v_key, v_pilot, v_status FROM public.election x
   WHERE x.id = p_election_id AND x.ballots_shuffled_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the ballots are not shuffled yet' USING ERRCODE = 'EL006';
  END IF;
  IF v_pilot AND v_status <> 'RESULTS_DECLARED' THEN
    RAISE EXCEPTION 'a pilot''s ballots are sealed until its paper result is declared' USING ERRCODE = 'EL001';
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

-- ---------------------------------------------------------------- privileges (§7.9)
GRANT SELECT, INSERT ON online_tally TO app_runtime;
--> statement-breakpoint
GRANT UPDATE (votes, entered_by_user_id, confirmed_by_user_id) ON online_tally TO app_runtime;
--> statement-breakpoint
-- Written only by record_turnout(), never changed: D53 keeps it permanently.
GRANT SELECT ON election_turnout TO app_runtime;
--> statement-breakpoint
GRANT SELECT ON online_tally, election_turnout TO readonly_ops;
--> statement-breakpoint
GRANT UPDATE (key_destroyed_by_user_id, key_destroyed_at) ON election TO app_runtime;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.record_turnout() FROM PUBLIC;
