CREATE TABLE "election_turnout" (
	"election_id" uuid PRIMARY KEY NOT NULL,
	"eligible" integer NOT NULL,
	"voted_online" integer NOT NULL,
	"voted_manual" integer NOT NULL,
	"voted_both" integer,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "election_turnout_eligible_check" CHECK ("election_turnout"."eligible" >= 0),
	CONSTRAINT "election_turnout_voted_online_check" CHECK ("election_turnout"."voted_online" >= 0),
	CONSTRAINT "election_turnout_voted_manual_check" CHECK ("election_turnout"."voted_manual" >= 0),
	CONSTRAINT "election_turnout_voted_both_check" CHECK ("election_turnout"."voted_both" >= 0)
);
--> statement-breakpoint
CREATE TABLE "online_tally" (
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
	CONSTRAINT "online_tally_line_check" CHECK ("online_tally"."line" IN ('CANDIDATE','ABSTAIN')),
	CONSTRAINT "online_tally_candidate_check" CHECK (("online_tally"."line" = 'CANDIDATE') = ("online_tally"."candidate_id" IS NOT NULL)),
	CONSTRAINT "online_tally_votes_check" CHECK ("online_tally"."votes" BETWEEN 0 AND 100000),
	CONSTRAINT "online_tally_confirmed_check" CHECK (("online_tally"."confirmed_at" IS NULL) = ("online_tally"."confirmed_by_user_id" IS NULL)),
	CONSTRAINT "online_tally_two_officers_check" CHECK ("online_tally"."confirmed_by_user_id" IS NULL OR "online_tally"."confirmed_by_user_id" <> "online_tally"."entered_by_user_id")
);
--> statement-breakpoint
ALTER TABLE "election" ADD COLUMN "results_declared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "election" ADD COLUMN "key_destroyed_by_user_id" text;--> statement-breakpoint
ALTER TABLE "election" ADD COLUMN "key_destroyed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "election_turnout" ADD CONSTRAINT "election_turnout_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "online_tally" ADD CONSTRAINT "online_tally_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "online_tally" ADD CONSTRAINT "online_tally_position_election_fk" FOREIGN KEY ("position_id","election_id") REFERENCES "public"."position"("id","election_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "online_tally" ADD CONSTRAINT "online_tally_candidate_position_fk" FOREIGN KEY ("candidate_id","position_id") REFERENCES "public"."candidate"("id","position_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "online_tally_candidate_uq" ON "online_tally" USING btree ("position_id","candidate_id") WHERE "online_tally"."line" = 'CANDIDATE';--> statement-breakpoint
CREATE UNIQUE INDEX "online_tally_abstain_uq" ON "online_tally" USING btree ("position_id") WHERE "online_tally"."line" = 'ABSTAIN';--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_key_destroyed_check" CHECK (("election"."key_destroyed_at" IS NULL) = ("election"."key_destroyed_by_user_id" IS NULL));--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_key_destroyed_needs_key_check" CHECK ("election"."key_destroyed_at" IS NULL OR "election"."public_key" IS NOT NULL);