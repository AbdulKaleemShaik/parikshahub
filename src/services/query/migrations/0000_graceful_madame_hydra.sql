CREATE SCHEMA "query";
--> statement-breakpoint
CREATE TABLE "query"."admit_view" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"reg_no" text NOT NULL,
	"centre_code" text,
	"centre_name" text,
	"district" integer,
	"shift" integer,
	"seat_no" integer,
	"allocation_version" integer DEFAULT 0 NOT NULL,
	"card_status" text DEFAULT 'none' NOT NULL,
	"card_id" uuid,
	"file_key" text,
	"run_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "query"."candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"reg_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	CONSTRAINT "candidates_reg_no_unique" UNIQUE("reg_no")
);
--> statement-breakpoint
CREATE TABLE "query"."card_registry" (
	"card_id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"reg_no" text NOT NULL,
	"centre_code" text NOT NULL,
	"centre_name" text NOT NULL,
	"shift" integer NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"issued_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "query"."card_runs" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"total" integer NOT NULL,
	"issued" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "query"."event_log" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"type" text NOT NULL,
	"envelope" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_log_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "query"."inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "query"."outbox" (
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
CREATE TABLE "query"."results" (
	"revision_no" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"reg_no" text NOT NULL,
	"rank" integer NOT NULL,
	"normalised" double precision NOT NULL,
	"selected" boolean NOT NULL,
	"department_code" text,
	"entry" jsonb NOT NULL,
	CONSTRAINT "results_revision_no_applicant_id_pk" PRIMARY KEY("revision_no","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "query"."revisions" (
	"revision_no" integer PRIMARY KEY NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"is_correction" boolean NOT NULL,
	"checksum" text NOT NULL,
	"entry_count" integer NOT NULL,
	"normalisation_version" integer NOT NULL,
	"departments_affected" jsonb NOT NULL,
	"header" jsonb NOT NULL,
	"staged_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_seq_index" ON "query"."outbox" USING btree ("seq") WHERE "query"."outbox"."published_at" is null;--> statement-breakpoint
CREATE INDEX "results_revision_no_reg_no_index" ON "query"."results" USING btree ("revision_no","reg_no");--> statement-breakpoint
CREATE INDEX "results_revision_no_department_code_index" ON "query"."results" USING btree ("revision_no","department_code") WHERE selected;--> statement-breakpoint
CREATE INDEX "results_revision_no_rank_index" ON "query"."results" USING btree ("revision_no","rank");--> statement-breakpoint
CREATE INDEX "results_applicant_id_index" ON "query"."results" USING btree ("applicant_id");