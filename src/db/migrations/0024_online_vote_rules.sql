-- Online voting (#34): exactly as in docs/architecture/database-design.md §7.8.
-- New refusal: SQLSTATE EL009, the member votes in person: they had no personal phone when the
-- electorate was frozen (E1), so an ONLINE participation is refused.

CREATE OR REPLACE FUNCTION public.voter_participation_guard()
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
  -- E1: only a member with a personal phone at the freeze votes online. A member not in the
  -- electorate at all is left to the foreign key, as before.
  IF NEW.channel = 'ONLINE' AND EXISTS (
       SELECT 1 FROM public.electorate_entry ee
        WHERE ee.election_id = NEW.election_id AND ee.member_id = NEW.member_id
          AND NOT ee.remote_allowed) THEN
    RAISE EXCEPTION 'the member votes in person' USING ERRCODE = 'EL009';
  END IF;
  NEW.voted_at := now();
  RETURN NEW;
END $$;
