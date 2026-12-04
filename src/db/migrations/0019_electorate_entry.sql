CREATE TABLE "electorate_entry" (
	"election_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"remote_allowed" boolean NOT NULL,
	CONSTRAINT "electorate_entry_pkey" PRIMARY KEY("election_id","member_id")
);
--> statement-breakpoint
ALTER TABLE "electorate_entry" ADD CONSTRAINT "electorate_entry_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "electorate_entry" ADD CONSTRAINT "electorate_entry_member_id_member_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "electorate_entry_member_idx" ON "electorate_entry" USING btree ("member_id");