-- Elections (#32): the rules Drizzle cannot express, exactly as in
-- docs/architecture/database-design.md §7.2 and §7.3, and ADR 0004 §2.
-- Refusals raise SQLSTATE EL001–EL006 (§7.2), which the elections module turns into reasons.

-- ---------------------------------------------------------------- election
-- * A new election is DRAFT, with no key, transition times or shuffle time.
-- * Status moves one step forward only; transition times come from the database clock.
-- * Round, pilot flag, scope and creator never change.
-- * Title, online voting and the voting window change only up to NOMINATIONS_CLOSED.
-- * The public key is entered or replaced only in NOMINATIONS_CLOSED, which clears the
--   fingerprint confirmation; from VOTING_OPEN on it is fixed (ADR 0004 §1).
-- * Nominations close only when every nomination is accepted or withdrawn.
-- * ballots_shuffled_at is set once, after voting closes; tallying an online election needs it.
CREATE FUNCTION public.election_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_order text[] := ARRAY['DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED','VOTING_OPEN',
                          'VOTING_CLOSED','TALLIED','RESULTS_DECLARED'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.public_key IS NOT NULL OR NEW.key_confirmed_at IS NOT NULL
       OR NEW.key_confirmed_by_user_id IS NOT NULL OR NEW.ballots_shuffled_at IS NOT NULL THEN
      RAISE EXCEPTION 'a new election starts as DRAFT, with no key' USING ERRCODE = 'EL001';
    END IF;
    NEW.nominations_opened_at := NULL;
    NEW.nominations_closed_at := NULL;
    NEW.voting_closed_at := NULL;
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
    ELSIF NEW.status = 'TALLIED' AND NEW.online_voting AND NEW.ballots_shuffled_at IS NULL THEN
      RAISE EXCEPTION 'the ballots are not shuffled yet' USING ERRCODE = 'EL006';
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

  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER election_guard
  BEFORE INSERT OR UPDATE ON public.election
  FOR EACH ROW EXECUTE FUNCTION public.election_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- position
-- Positions are added only while the election is DRAFT. app_runtime has no UPDATE on position.
-- The election row is read FOR SHARE, so a status change waits for this insert to commit and
-- an insert waits for a status change (the foreign key's FOR KEY SHARE doesn't conflict with it).
CREATE FUNCTION public.position_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_status text;
BEGIN
  SELECT e.status INTO v_status FROM public.election e WHERE e.id = NEW.election_id FOR SHARE;
  IF v_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'positions are added only to a DRAFT election' USING ERRCODE = 'EL001';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER position_guard
  BEFORE INSERT ON public.position
  FOR EACH ROW EXECUTE FUNCTION public.position_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- candidate
-- * Entered only in NOMINATIONS_OPEN, as NOMINATED or ACCEPTED; election and round come from
--   the position.
-- * Who, which position, source, nominator, seconder and enterer never change.
-- * Status moves only as database-design.md §7.2 lists (invariant 5).
-- * D62: no live candidacy for a member linked to an active Election Committee Member grant.
-- * D56, invariant 8: no live candidacy for a member who holds an office in the round from
--   another election (office_holder outlives D52's removal of candidates).
-- The election row is read FOR SHARE, so closing nominations waits for a nomination being
-- entered or withdrawn, and sees it (EL004, invariant 5). Then the member row is locked, so this
-- and role_assignment_guard queue for one person.
CREATE FUNCTION public.candidate_guard()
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

CREATE TRIGGER candidate_guard
  BEFORE INSERT OR UPDATE ON public.candidate
  FOR EACH ROW EXECUTE FUNCTION public.candidate_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- role_assignment (D62)
-- * A grant's role, user, scope, granter, time and member link never change; only revoked_at,
--   once: a revoked grant stays revoked (granting again makes a new row, checked as new).
-- * No Election Committee Member grant for a member with a NOMINATED, ACCEPTED or TIED
--   candidacy.
CREATE FUNCTION public.role_assignment_guard()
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
--> statement-breakpoint

CREATE TRIGGER role_assignment_guard
  BEFORE INSERT OR UPDATE ON public.role_assignment
  FOR EACH ROW EXECUTE FUNCTION public.role_assignment_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- ballots (ADR 0004 §2)
-- The cast box is written only here, under the election row's lock. FOR SHARE needs UPDATE
-- privilege on the table, which the owner has whatever app_runtime's grants on election are.
-- clock_timestamp(), not now(): a vote that waited for the lock must not land after close.
CREATE FUNCTION public.cast_ballot(p_election_id uuid, p_ciphertext bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
BEGIN
  SELECT x.status, x.online_voting, x.voting_opens_at, x.voting_closes_at INTO e
    FROM public.election x WHERE x.id = p_election_id FOR SHARE;
  IF NOT FOUND OR e.status <> 'VOTING_OPEN' OR NOT e.online_voting
     OR clock_timestamp() < e.voting_opens_at OR clock_timestamp() >= e.voting_closes_at THEN
    RAISE EXCEPTION 'the election is not open for online votes' USING ERRCODE = 'EL005';
  END IF;
  INSERT INTO public.ballot_cast (election_id, ciphertext) VALUES (p_election_id, p_ciphertext);
END $$;
--> statement-breakpoint

-- Moves an election's ballots from the cast box to ballot, once, after voting closes: in random
-- order (gen_random_uuid(), the strong random source) with new ids, so every shuffled row shares
-- one transaction id and the order on disk says nothing. The cast box is truncated, replacing
-- its file, only when no other election's ballots are left in it (ADR 0004 §2, §4).
CREATE FUNCTION public.shuffle_ballots(p_election_id uuid, p_actor_user_id text,
                                       p_request_id text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_status text;
  v_shuffled timestamptz;
  v_count integer;
BEGIN
  SELECT x.status, x.ballots_shuffled_at INTO v_status, v_shuffled
    FROM public.election x WHERE x.id = p_election_id FOR UPDATE;
  IF NOT FOUND OR v_status <> 'VOTING_CLOSED' OR v_shuffled IS NOT NULL THEN
    RAISE EXCEPTION 'ballots are shuffled once, after voting closes' USING ERRCODE = 'EL006';
  END IF;

  LOCK TABLE public.ballot_cast IN ACCESS EXCLUSIVE MODE;

  INSERT INTO public.ballot (election_id, ciphertext)
  SELECT c.election_id, c.ciphertext FROM public.ballot_cast c
   WHERE c.election_id = p_election_id
   ORDER BY gen_random_uuid();
  GET DIAGNOSTICS v_count = ROW_COUNT;

  DELETE FROM public.ballot_cast c WHERE c.election_id = p_election_id;
  IF NOT EXISTS (SELECT 1 FROM public.ballot_cast) THEN
    TRUNCATE public.ballot_cast;
  END IF;

  UPDATE public.election SET ballots_shuffled_at = now() WHERE id = p_election_id;

  INSERT INTO public.audit_entry (actor_type, actor_id, action, entity_type, entity_id, after,
                                  request_id)
  VALUES ('STAFF', p_actor_user_id, 'election.shuffle_ballots', 'election', p_election_id::text,
          jsonb_build_object('ballots', v_count), p_request_id);
  RETURN v_count;
END $$;
--> statement-breakpoint

-- For the committee's check that online ballots equal online participation (D57).
CREATE FUNCTION public.count_ballots(p_election_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.election x
                  WHERE x.id = p_election_id AND x.ballots_shuffled_at IS NOT NULL) THEN
    RAISE EXCEPTION 'the ballots are not shuffled yet' USING ERRCODE = 'EL006';
  END IF;
  RETURN (SELECT count(*)::integer FROM public.ballot b WHERE b.election_id = p_election_id);
END $$;
--> statement-breakpoint

-- For the offline tally (ADR 0004 §3): the election's public key and its shuffled ciphertexts,
-- in stored order. Each export is audited, with the count only.
CREATE FUNCTION public.export_ballots(p_election_id uuid, p_actor_user_id text,
                                      p_request_id text DEFAULT NULL)
RETURNS TABLE (public_key bytea, ciphertext bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_key bytea;
  v_count integer;
BEGIN
  SELECT x.public_key INTO v_key FROM public.election x
   WHERE x.id = p_election_id AND x.ballots_shuffled_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the ballots are not shuffled yet' USING ERRCODE = 'EL006';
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

-- ---------------------------------------------------------------- privileges (§7.3)
GRANT SELECT, INSERT ON election_round, election, position, candidate TO app_runtime;
--> statement-breakpoint
-- office_holder: read only until #36 writes it with the results, adding then the composite
-- foreign key to position and the round copied from the election, as candidate has.
GRANT SELECT ON office_holder TO app_runtime;
--> statement-breakpoint
GRANT UPDATE (title, status, online_voting, voting_opens_at, voting_closes_at, public_key,
              key_confirmed_by_user_id, key_confirmed_at, updated_at, version)
  ON election TO app_runtime;
--> statement-breakpoint
GRANT UPDATE (status, updated_at, version) ON candidate TO app_runtime;
--> statement-breakpoint
GRANT SELECT ON election_round, election, position, candidate, office_holder TO readonly_ops;
--> statement-breakpoint

-- ballot_cast and ballot: no grant to app_runtime or readonly_ops (ADR 0004 §2). This is the
-- deliberate exception to "readonly_ops reads every table without credentials": never add one.
REVOKE ALL ON ballot_cast, ballot FROM app_runtime, readonly_ops;
--> statement-breakpoint

REVOKE ALL ON FUNCTION public.cast_ballot(uuid, bytea), public.shuffle_ballots(uuid, text, text),
                       public.count_ballots(uuid), public.export_ballots(uuid, text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.cast_ballot(uuid, bytea), public.shuffle_ballots(uuid, text, text),
                          public.count_ballots(uuid), public.export_ballots(uuid, text, text)
  TO app_runtime;
