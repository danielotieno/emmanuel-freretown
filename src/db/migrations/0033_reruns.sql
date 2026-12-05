DROP INDEX "candidate_one_per_round_uq";--> statement-breakpoint
ALTER TABLE "candidate" ADD COLUMN "in_rerun" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "election" ADD COLUMN "kind" text DEFAULT 'REGULAR' NOT NULL;--> statement-breakpoint
ALTER TABLE "election" ADD COLUMN "parent_election_id" uuid;--> statement-breakpoint
ALTER TABLE "election" ADD COLUMN "rerun_position_id" uuid;--> statement-breakpoint
ALTER TABLE "office_holder" ADD COLUMN "member_name" text NOT NULL;--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_parent_election_id_election_id_fk" FOREIGN KEY ("parent_election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_rerun_position_fk" FOREIGN KEY ("rerun_position_id","parent_election_id") REFERENCES "public"."position"("id","election_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "office_holder" ADD CONSTRAINT "office_holder_position_election_fk" FOREIGN KEY ("position_id","election_id") REFERENCES "public"."position"("id","election_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "election_rerun_position_uq" ON "election" USING btree ("rerun_position_id") WHERE "election"."rerun_position_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "candidate_one_per_round_uq" ON "candidate" USING btree ("round_id","member_id") WHERE "candidate"."round_id" IS NOT NULL AND NOT "candidate"."in_rerun" AND "candidate"."status" IN ('NOMINATED','ACCEPTED','TIED','ELECTED');--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_kind_check" CHECK ("election"."kind" IN ('REGULAR','RERUN'));--> statement-breakpoint
ALTER TABLE "election" ADD CONSTRAINT "election_rerun_check" CHECK (("election"."kind" = 'RERUN') = ("election"."parent_election_id" IS NOT NULL) AND ("election"."parent_election_id" IS NULL) = ("election"."rerun_position_id" IS NULL) AND ("election"."kind" = 'REGULAR' OR NOT "election"."is_pilot"));