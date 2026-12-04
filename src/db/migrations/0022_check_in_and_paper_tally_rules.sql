-- Check-in and paper totals (#35): exactly as in docs/architecture/database-design.md §7.7.
-- New refusal: SQLSTATE EL008, the member can no longer vote (D71).

-- ---------------------------------------------------------------- voter_participation
-- * Recorded only while the election is VOTING_OPEN. The election row is read FOR SHARE, so
--   closing voting waits for a vote or check-in being recorded, and the reverse.
-- * An ONLINE row only when the election has online voting (D37's fallback has none).
-- * Not for a member whose record is no longer ACTIVE or INACTIVE (D71, EL008): they stay in
--   the electorate, but their phone number is released (D20).
-- * voted_at comes from the database clock.
-- One row per member per election is the primary key (invariant 2); only a member in the
-- electorate is the foreign key. The application can't change or delete a row (grants below).
-- A check-in isn't held to the online voting window: the committee closes voting when the
-- paper queue is done.
CREATE FUNCTION public.voter_participation_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  v_member_status text;
BEGIN
  SELECT x.status, x.online_voting INTO e
    FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
  IF NOT FOUND OR e.status <> 'VOTING_OPEN' THEN
    RAISE EXCEPTION 'a vote is recorded only while voting is open' USING ERRCODE = 'EL001';
  END IF;
  IF NEW.channel = 'ONLINE' AND NOT e.online_voting THEN
    RAISE EXCEPTION 'the election is not open for online votes' USING ERRCODE = 'EL005';
  END IF;
  SELECT m.status INTO v_member_status
    FROM public.member m WHERE m.id = NEW.member_id FOR SHARE;
  IF v_member_status IS NULL OR v_member_status NOT IN ('ACTIVE', 'INACTIVE') THEN
    RAISE EXCEPTION 'the member can no longer vote' USING ERRCODE = 'EL008';
  END IF;
  NEW.voted_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER voter_participation_guard
  BEFORE INSERT ON public.voter_participation
  FOR EACH ROW EXECUTE FUNCTION public.voter_participation_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- pilot_paper_checkin (D38)
-- Only at a pilot, while VOTING_OPEN, for a member whose participation is ONLINE (the foreign
-- key needs a participation; this needs it to be the online one). Same D71 refusal.
CREATE FUNCTION public.pilot_paper_checkin_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  e record;
  v_member_status text;
BEGIN
  SELECT x.status, x.is_pilot INTO e
    FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
  IF NOT FOUND OR e.status <> 'VOTING_OPEN' OR NOT e.is_pilot
     OR NOT EXISTS (SELECT 1 FROM public.voter_participation p
                     WHERE p.election_id = NEW.election_id AND p.member_id = NEW.member_id
                       AND p.channel = 'ONLINE') THEN
    RAISE EXCEPTION 'only for a pilot''s online voter, while voting is open' USING ERRCODE = 'EL001';
  END IF;
  SELECT m.status INTO v_member_status
    FROM public.member m WHERE m.id = NEW.member_id FOR SHARE;
  IF v_member_status IS NULL OR v_member_status NOT IN ('ACTIVE', 'INACTIVE') THEN
    RAISE EXCEPTION 'the member can no longer vote' USING ERRCODE = 'EL008';
  END IF;
  NEW.checked_in_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE TRIGGER pilot_paper_checkin_guard
  BEFORE INSERT ON public.pilot_paper_checkin
  FOR EACH ROW EXECUTE FUNCTION public.pilot_paper_checkin_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- paper_tally (D72)
-- * Entered, re-entered and confirmed only while the election is VOTING_CLOSED.
-- * Only for a contested position (two or more ACCEPTED candidates, E3), and a candidate line
--   only for an ACCEPTED candidate of that position.
-- * A new line is unconfirmed. An unconfirmed line's votes may be entered again, by anyone
--   allowed; a confirmed line never changes. Confirming changes nothing else.
-- * entered_at and confirmed_at come from the database clock. Two different officers is the
--   CHECK paper_tally_two_officers_check.
CREATE FUNCTION public.paper_tally_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_status text;
BEGIN
  SELECT x.status INTO v_status FROM public.election x WHERE x.id = NEW.election_id FOR SHARE;
  IF v_status IS DISTINCT FROM 'VOTING_CLOSED' THEN
    RAISE EXCEPTION 'paper totals are entered after voting closes, before the tally' USING ERRCODE = 'EL001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.confirmed_at IS NOT NULL OR NEW.confirmed_by_user_id IS NOT NULL THEN
      RAISE EXCEPTION 'a new paper total is not confirmed' USING ERRCODE = 'EL001';
    END IF;
    IF (SELECT count(*) FROM public.candidate c
         WHERE c.position_id = NEW.position_id AND c.status = 'ACCEPTED') < 2 THEN
      RAISE EXCEPTION 'an unopposed position has no tally' USING ERRCODE = 'EL001';
    END IF;
    IF NEW.line = 'CANDIDATE' AND NOT EXISTS (
         SELECT 1 FROM public.candidate c
          WHERE c.id = NEW.candidate_id AND c.position_id = NEW.position_id
            AND c.status = 'ACCEPTED') THEN
      RAISE EXCEPTION 'a tally line is for an accepted candidate of the position' USING ERRCODE = 'EL001';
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
    RAISE EXCEPTION 'confirmed paper totals are final' USING ERRCODE = 'EL001';
  END IF;
  IF NEW.confirmed_by_user_id IS NOT NULL THEN
    IF NEW.votes IS DISTINCT FROM OLD.votes
       OR NEW.entered_by_user_id IS DISTINCT FROM OLD.entered_by_user_id THEN
      RAISE EXCEPTION 'confirming a paper total changes nothing else' USING ERRCODE = 'EL001';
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

CREATE TRIGGER paper_tally_guard
  BEFORE INSERT OR UPDATE ON public.paper_tally
  FOR EACH ROW EXECUTE FUNCTION public.paper_tally_guard();
--> statement-breakpoint

-- ---------------------------------------------------------------- privileges
-- Participation and the pilot's paper check-in are written once and never changed; D51's
-- removal (#121) runs as the owner. Paper totals: the application may enter them again and
-- confirm them, never delete them.
GRANT SELECT, INSERT ON voter_participation, pilot_paper_checkin, paper_tally TO app_runtime;
--> statement-breakpoint
GRANT UPDATE (votes, entered_by_user_id, confirmed_by_user_id) ON paper_tally TO app_runtime;
--> statement-breakpoint
GRANT SELECT ON voter_participation, pilot_paper_checkin, paper_tally TO readonly_ops;
