CREATE TABLE "election_list_check" (
	"election_id" uuid PRIMARY KEY NOT NULL,
	"signer_name" text NOT NULL,
	"signer_role" text NOT NULL,
	"signed_on" date NOT NULL,
	"recorded_by_user_id" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "election_list_check_signer_name_check" CHECK (length(btrim("election_list_check"."signer_name")) BETWEEN 2 AND 120),
	CONSTRAINT "election_list_check_signer_role_check" CHECK ("election_list_check"."signer_role" IN ('HBC_CHAIR','ALL_HBC_CHAIR','DEPARTMENT_LEADER','PATRON_OR_MATRON','COMMITTEE_MEMBER'))
);
--> statement-breakpoint
CREATE TABLE "election_list_removal" (
	"election_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	CONSTRAINT "election_list_removal_pkey" PRIMARY KEY("election_id","member_id")
);
--> statement-breakpoint
CREATE TABLE "phone_change_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"phone_e164" text,
	"remove_phone" boolean DEFAULT false NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"requested_by_user_id" text NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone,
	CONSTRAINT "phone_change_request_phone_check" CHECK ("phone_change_request"."phone_e164" IS NULL OR "phone_change_request"."phone_e164" ~ '^\+254[17][0-9]{8}$'),
	CONSTRAINT "phone_change_request_reason_check" CHECK (length(btrim("phone_change_request"."reason")) BETWEEN 3 AND 500),
	CONSTRAINT "phone_change_request_status_check" CHECK ("phone_change_request"."status" IN ('PENDING','APPROVED','REJECTED','WITHDRAWN')),
	CONSTRAINT "phone_change_request_decided_check" CHECK (("phone_change_request"."status" = 'PENDING') = ("phone_change_request"."decided_at" IS NULL)),
	CONSTRAINT "phone_change_request_decider_check" CHECK (("phone_change_request"."decided_at" IS NULL) = ("phone_change_request"."decided_by_user_id" IS NULL)),
	CONSTRAINT "phone_change_request_number_check" CHECK (CASE WHEN "phone_change_request"."status" = 'PENDING' THEN ("phone_change_request"."phone_e164" IS NULL) = "phone_change_request"."remove_phone" ELSE "phone_change_request"."phone_e164" IS NULL END)
);
--> statement-breakpoint
ALTER TABLE "election_list_check" ADD CONSTRAINT "election_list_check_election_id_election_id_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "election_list_removal" ADD CONSTRAINT "election_list_removal_member_id_member_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "election_list_removal" ADD CONSTRAINT "election_list_removal_check_fk" FOREIGN KEY ("election_id") REFERENCES "public"."election_list_check"("election_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phone_change_request" ADD CONSTRAINT "phone_change_request_member_id_member_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."member"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "phone_change_request_pending_uq" ON "phone_change_request" USING btree ("member_id") WHERE "phone_change_request"."status" = 'PENDING';