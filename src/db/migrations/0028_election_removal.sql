CREATE TABLE "election_complaint" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"election_id" uuid NOT NULL,
	"opened_by_user_id" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_by_user_id" text,
	"settled_at" timestamp with time zone,
	CONSTRAINT "election_complaint_settled_check" CHECK (("election_complaint"."settled_at" IS NULL) = ("election_complaint"."settled_by_user_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "position_totals" (
	"position_id" uuid PRIMARY KEY NOT NULL,
	"election_id" uuid NOT NULL,
	"paper_ballots" integer NOT NULL,
	"paper_abstentions" integer NOT NULL,
	"paper_spoilt" integer NOT NULL,
	"online_ballots" integer,
	"online_abstentions" integer,
	"online_agrees" boolean,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "position_totals_paper_ballots_check" CHECK ("position_totals"."paper_ballots" >= 0),
	CONSTRAINT "position_totals_paper_abstentions_check" CHECK ("position_totals"."paper_abstentions" >= 0),
	CONSTRAINT "position_totals_paper_spoilt_check" CHECK ("position_totals"."paper_spoilt" >= 0),
	CONSTRAINT "position_totals_online_ballots_check" CHECK ("position_totals"."online_ballots" >= 0),
	CONSTRAINT "position_totals_online_abstentions_check" CHECK ("position_totals"."online_abstentions" >= 0),
	CONSTRAINT "position_totals_online_check" CHECK (("position_totals"."online_ballots" IS NULL) = ("position_totals"."online_abstentions" IS NULL)),
	CONSTRAINT "position_totals_agrees_check" CHECK ("position_totals"."online_agrees" IS NULL OR "position_totals"."online_ballots" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "candidate" ALTER COLUMN "nominated_by_member_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "candidate" ALTER COLUMN "seconded_by_member_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "election" ADD COLUMN "records_removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "election" ADD COLUMN "nominations_removed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "election_complaint" ADD CONSTRAINT "election_complaint_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "position_totals" ADD CONSTRAINT "position_totals_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "position_totals" ADD CONSTRAINT "position_totals_position_election_fk" FOREIGN KEY ("position_id","election_id") REFERENCES "public"."position"("id","election_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "election_complaint_open_uq" ON "election_complaint" USING btree ("election_id") WHERE "election_complaint"."settled_at" IS NULL;--> statement-breakpoint
ALTER TABLE "candidate" ADD CONSTRAINT "candidate_nomination_check" CHECK (("candidate"."nominated_by_member_id" IS NOT NULL AND "candidate"."seconded_by_member_id" IS NOT NULL) OR ("candidate"."nominated_by_member_id" IS NULL AND "candidate"."seconded_by_member_id" IS NULL AND "candidate"."status" IN ('ELECTED', 'TIED')));