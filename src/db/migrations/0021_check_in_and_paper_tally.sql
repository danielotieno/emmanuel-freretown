CREATE TABLE "paper_tally" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"election_id" uuid NOT NULL,
	"position_id" uuid NOT NULL,
	"line" text NOT NULL,
	"candidate_id" uuid,
	"votes" integer NOT NULL,
	"entered_by_user_id" text NOT NULL,
	"entered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_by_user_id" text,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "paper_tally_line_check" CHECK ("paper_tally"."line" IN ('CANDIDATE','ABSTAIN','SPOILT')),
	CONSTRAINT "paper_tally_candidate_check" CHECK (("paper_tally"."line" = 'CANDIDATE') = ("paper_tally"."candidate_id" IS NOT NULL)),
	CONSTRAINT "paper_tally_votes_check" CHECK ("paper_tally"."votes" BETWEEN 0 AND 100000),
	CONSTRAINT "paper_tally_confirmed_check" CHECK (("paper_tally"."confirmed_at" IS NULL) = ("paper_tally"."confirmed_by_user_id" IS NULL)),
	CONSTRAINT "paper_tally_two_officers_check" CHECK ("paper_tally"."confirmed_by_user_id" IS NULL OR "paper_tally"."confirmed_by_user_id" <> "paper_tally"."entered_by_user_id")
);
--> statement-breakpoint
CREATE TABLE "pilot_paper_checkin" (
	"election_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"recorded_by_user_id" text NOT NULL,
	"checked_in_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pilot_paper_checkin_pkey" PRIMARY KEY("election_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "voter_participation" (
	"election_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"recorded_by_user_id" text,
	"voted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voter_participation_pkey" PRIMARY KEY("election_id","member_id"),
	CONSTRAINT "voter_participation_channel_check" CHECK ("voter_participation"."channel" IN ('ONLINE','MANUAL')),
	CONSTRAINT "voter_participation_recorded_by_check" CHECK (("voter_participation"."channel" = 'MANUAL') = ("voter_participation"."recorded_by_user_id" IS NOT NULL))
);
--> statement-breakpoint
-- Moved up by hand: paper_tally_candidate_position_fk below needs it to exist first.
ALTER TABLE "candidate" ADD CONSTRAINT "candidate_id_position_uq" UNIQUE("id","position_id");--> statement-breakpoint
ALTER TABLE "paper_tally" ADD CONSTRAINT "paper_tally_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paper_tally" ADD CONSTRAINT "paper_tally_position_election_fk" FOREIGN KEY ("position_id","election_id") REFERENCES "public"."position"("id","election_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paper_tally" ADD CONSTRAINT "paper_tally_candidate_position_fk" FOREIGN KEY ("candidate_id","position_id") REFERENCES "public"."candidate"("id","position_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pilot_paper_checkin" ADD CONSTRAINT "pilot_paper_checkin_participation_fk" FOREIGN KEY ("election_id","member_id") REFERENCES "public"."voter_participation"("election_id","member_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voter_participation" ADD CONSTRAINT "voter_participation_electorate_fk" FOREIGN KEY ("election_id","member_id") REFERENCES "public"."electorate_entry"("election_id","member_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "paper_tally_candidate_uq" ON "paper_tally" USING btree ("position_id","candidate_id") WHERE "paper_tally"."line" = 'CANDIDATE';--> statement-breakpoint
CREATE UNIQUE INDEX "paper_tally_other_uq" ON "paper_tally" USING btree ("position_id","line") WHERE "paper_tally"."line" <> 'CANDIDATE';
