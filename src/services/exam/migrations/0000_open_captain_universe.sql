CREATE SCHEMA "exam";
--> statement-breakpoint
CREATE TABLE "exam"."admit_cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"allocation_version" integer NOT NULL,
	"photo_version" integer NOT NULL,
	"status" text NOT NULL,
	"reissue" boolean DEFAULT false NOT NULL,
	"run_id" uuid,
	"file_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issued_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoke_reason" text,
	CONSTRAINT "one_card_per_version" UNIQUE("applicant_id","allocation_version","photo_version")
);
--> statement-breakpoint
CREATE TABLE "exam"."allocation_history" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"centre_id" integer,
	"shift" integer,
	"seat_no" integer,
	"reason" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exam"."allocation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"force" boolean DEFAULT false NOT NULL,
	"checksum" text,
	"input_checksum" text,
	"candidate_count" integer,
	"allocated" integer,
	"unallocated" integer,
	"snapshot_key" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "exam"."allocations" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"centre_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"version" integer NOT NULL,
	"run_id" uuid NOT NULL,
	"outside_preference" boolean DEFAULT false NOT NULL,
	"reason" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "one_candidate_per_seat" UNIQUE("centre_id","shift","seat_no")
);
--> statement-breakpoint
CREATE TABLE "exam"."attendance" (
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"status" text NOT NULL,
	"centre_code" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_applicant_id_shift_pk" PRIMARY KEY("applicant_id","shift")
);
--> statement-breakpoint
CREATE TABLE "exam"."candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"reg_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"district_prefs" integer[] NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"fee_waived" boolean NOT NULL,
	"fee_paid" boolean DEFAULT false NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"photo_key" text,
	"photo_version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exam"."card_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"total" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exam"."centres" (
	"id" serial PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"district" integer NOT NULL,
	"address" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"cancel_reason" text,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "centres_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "exam"."inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exam"."outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"kind" text NOT NULL,
	"type" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"payload" jsonb NOT NULL,
	"compat" jsonb,
	"job_options" jsonb,
	"trace_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "exam"."seats" (
	"centre_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	CONSTRAINT "seats_centre_id_shift_seat_no_pk" PRIMARY KEY("centre_id","shift","seat_no")
);
--> statement-breakpoint
CREATE TABLE "exam"."unplaced" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "exam"."allocations" ADD CONSTRAINT "allocations_centre_id_shift_seat_no_seats_centre_id_shift_seat_no_fk" FOREIGN KEY ("centre_id","shift","seat_no") REFERENCES "exam"."seats"("centre_id","shift","seat_no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam"."seats" ADD CONSTRAINT "seats_centre_id_centres_id_fk" FOREIGN KEY ("centre_id") REFERENCES "exam"."centres"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_live_card" ON "exam"."admit_cards" USING btree ("applicant_id") WHERE status in ('queued', 'ready');--> statement-breakpoint
CREATE INDEX "admit_cards_status_created_at_index" ON "exam"."admit_cards" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "admit_cards_run_id_index" ON "exam"."admit_cards" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "candidates_reg_no_index" ON "exam"."candidates" USING btree ("reg_no");--> statement-breakpoint
CREATE INDEX "outbox_seq_index" ON "exam"."outbox" USING btree ("seq") WHERE "exam"."outbox"."published_at" is null;