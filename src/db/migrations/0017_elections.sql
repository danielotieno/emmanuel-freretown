CREATE TABLE "ballot" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"election_id" uuid NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	CONSTRAINT "ballot_ciphertext_check" CHECK (length("ballot"."ciphertext") BETWEEN 1 AND 8192)
);
--> statement-breakpoint
CREATE TABLE "ballot_cast" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"election_id" uuid NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	CONSTRAINT "ballot_cast_ciphertext_check" CHECK (length("ballot_cast"."ciphertext") BETWEEN 1 AND 8192)
);
--> statement-breakpoint
CREATE TABLE "candidate" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"position_id" uuid NOT NULL,
	"election_id" uuid NOT NULL,
	"round_id" uuid,
	"member_id" uuid NOT NULL,
	"source" text NOT NULL,
	"nominated_by_member_id" uuid NOT NULL,
	"seconded_by_member_id" uuid NOT NULL,
	"status" text DEFAULT 'NOMINATED' NOT NULL,
	"entered_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "candidate_source_check" CHECK ("candidate"."source" IN ('PRE','FLOOR')),
	CONSTRAINT "candidate_status_check" CHECK (status IN ('NOMINATED','ACCEPTED','WITHDRAWN','TIED','ELECTED','NOT_ELECTED'))
);
--> statement-breakpoint
CREATE TABLE "election" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"round_id" uuid,
	"is_pilot" boolean DEFAULT false NOT NULL,
	"title" text NOT NULL,
	"scope_type" text NOT NULL,
	"hbc_id" uuid,
	"department_id" uuid,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"online_voting" boolean DEFAULT true NOT NULL,
	"voting_opens_at" timestamp with time zone,
	"voting_closes_at" timestamp with time zone,
	"nominations_opened_at" timestamp with time zone,
	"nominations_closed_at" timestamp with time zone,
	"voting_closed_at" timestamp with time zone,
	"public_key" "bytea",
	"public_key_fingerprint" "bytea" GENERATED ALWAYS AS (substring(sha256(public_key) FROM 1 FOR 16)) STORED,
	"key_confirmed_by_user_id" text,
	"key_confirmed_at" timestamp with time zone,
	"ballots_shuffled_at" timestamp with time zone,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "election_title_check" CHECK (length(btrim("election"."title")) BETWEEN 2 AND 120),
	CONSTRAINT "election_scope_type_check" CHECK ("election"."scope_type" IN ('HBC','DEPARTMENT','PARISH')),
	CONSTRAINT "election_status_check" CHECK (status IN ('DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED','VOTING_OPEN','VOTING_CLOSED','TALLIED','RESULTS_DECLARED')),
	CONSTRAINT "election_public_key_check" CHECK ("election"."public_key" IS NULL OR (length("election"."public_key") = 65 AND get_byte("election"."public_key", 0) = 4)),
	CONSTRAINT "election_pilot_round_check" CHECK ("election"."is_pilot" = ("election"."round_id" IS NULL)),
	CONSTRAINT "election_hbc_check" CHECK (("election"."scope_type" = 'HBC') = ("election"."hbc_id" IS NOT NULL)),
	CONSTRAINT "election_department_check" CHECK (("election"."scope_type" = 'DEPARTMENT') = ("election"."department_id" IS NOT NULL)),
	CONSTRAINT "election_window_check" CHECK ("election"."voting_opens_at" IS NULL OR "election"."voting_closes_at" IS NULL OR "election"."voting_closes_at" > "election"."voting_opens_at"),
	CONSTRAINT "election_key_confirmed_check" CHECK (("election"."key_confirmed_at" IS NULL) = ("election"."key_confirmed_by_user_id" IS NULL)),
	CONSTRAINT "election_key_confirmed_needs_key_check" CHECK ("election"."key_confirmed_at" IS NULL OR "election"."public_key" IS NOT NULL),
	CONSTRAINT "election_ready_to_vote_check" CHECK ("election"."status" IN ('DRAFT','NOMINATIONS_OPEN','NOMINATIONS_CLOSED') OR ("election"."voting_opens_at" IS NOT NULL AND "election"."voting_closes_at" IS NOT NULL AND (NOT "election"."online_voting" OR "election"."key_confirmed_at" IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE "election_round" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "election_round_title_check" CHECK (length(btrim("election_round"."title")) BETWEEN 2 AND 120)
);
--> statement-breakpoint
CREATE TABLE "office_holder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"election_id" uuid NOT NULL,
	"position_id" uuid NOT NULL,
	"round_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"declared_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "office_holder_position_uq" UNIQUE("position_id")
);
--> statement-breakpoint
CREATE TABLE "position" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"election_id" uuid NOT NULL,
	"title" text NOT NULL,
	"sort_order" integer NOT NULL,
	"seats" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "position_election_title_uq" UNIQUE("election_id","title"),
	CONSTRAINT "position_election_sort_uq" UNIQUE("election_id","sort_order"),
	CONSTRAINT "position_id_election_uq" UNIQUE("id","election_id"),
	CONSTRAINT "position_title_check" CHECK (length(btrim("position"."title")) BETWEEN 2 AND 80),
	CONSTRAINT "position_seats_check" CHECK ("position"."seats" = 1)
);
--> statement-breakpoint
ALTER TABLE "role_assignment" DROP CONSTRAINT "role_assignment_role_check";--> statement-breakpoint
ALTER TABLE "role_assignment" ADD COLUMN "member_id" uuid;--> statement-breakpoint
ALTER TABLE "role_assignment" ADD COLUMN "no_member_record" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ballot" ADD CONSTRAINT "ballot_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ballot_cast" ADD CONSTRAINT "ballot_cast_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "candidate" ADD CONSTRAINT "candidate_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "candidate" ADD CONSTRAINT "candidate_round_id_election_round_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."election_round"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "candidate" ADD CONSTRAINT "candidate_member_id_member_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "candidate" ADD CONSTRAINT "candidate_nominated_by_member_id_member_id_fk" FOREIGN KEY ("nominated_by_member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "candidate" ADD CONSTRAINT "candidate_seconded_by_member_id_member_id_fk" FOREIGN KEY ("seconded_by_member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "candidate" ADD CONSTRAINT "candidate_position_election_fk" FOREIGN KEY ("position_id","election_id") REFERENCES "public"."position"("id","election_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_round_id_election_round_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."election_round"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_hbc_id_hbc_id_fk" FOREIGN KEY ("hbc_id") REFERENCES "public"."hbc"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_department_id_department_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."department"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "office_holder" ADD CONSTRAINT "office_holder_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "office_holder" ADD CONSTRAINT "office_holder_position_id_position_id_fk" FOREIGN KEY ("position_id") REFERENCES "public"."position"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "office_holder" ADD CONSTRAINT "office_holder_round_id_election_round_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."election_round"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "office_holder" ADD CONSTRAINT "office_holder_member_id_member_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "position" ADD CONSTRAINT "position_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ballot_election_idx" ON "ballot" USING btree ("election_id");--> statement-breakpoint
CREATE UNIQUE INDEX "candidate_position_member_uq" ON "candidate" USING btree ("position_id","member_id") WHERE "candidate"."status" <> 'WITHDRAWN';--> statement-breakpoint
CREATE UNIQUE INDEX "candidate_one_per_round_uq" ON "candidate" USING btree ("round_id","member_id") WHERE "candidate"."round_id" IS NOT NULL AND "candidate"."status" IN ('NOMINATED','ACCEPTED','TIED','ELECTED');--> statement-breakpoint
CREATE INDEX "candidate_election_idx" ON "candidate" USING btree ("election_id");--> statement-breakpoint
CREATE UNIQUE INDEX "office_holder_one_per_round_uq" ON "office_holder" USING btree ("round_id","member_id");--> statement-breakpoint
ALTER TABLE "role_assignment" ADD CONSTRAINT "role_assignment_member_id_member_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_assignment" ADD CONSTRAINT "role_assignment_member_link_check" CHECK (CASE WHEN "role_assignment"."role" = 'ELECTION_COMMITTEE_MEMBER' THEN ("role_assignment"."member_id" IS NOT NULL) <> "role_assignment"."no_member_record" AND "role_assignment"."scope_type" = 'GLOBAL' ELSE "role_assignment"."member_id" IS NULL AND NOT "role_assignment"."no_member_record" END);--> statement-breakpoint
ALTER TABLE "role_assignment" ADD CONSTRAINT "role_assignment_role_check" CHECK ("role_assignment"."role" IN ('SUPER_ADMIN','MEMBERSHIP_ADMIN','REGISTRATION_OFFICER','ELECTION_COMMITTEE_MEMBER'));