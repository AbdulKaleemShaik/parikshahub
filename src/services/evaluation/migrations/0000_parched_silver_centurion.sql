CREATE SCHEMA "evaluation";
--> statement-breakpoint
CREATE TABLE "evaluation"."answer_keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"stage" text NOT NULL,
	"items" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_keys_shift_version_unique" UNIQUE("shift","version")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."attendance" (
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"status" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_applicant_id_shift_pk" PRIMARY KEY("applicant_id","shift")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"batch_ref" text NOT NULL,
	"declared_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "batches_hub_id_batch_ref_unique" UNIQUE("hub_id","batch_ref")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"reg_no" text NOT NULL,
	"dob" date NOT NULL,
	"shift" integer,
	"centre_code" text,
	"allocation_version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "candidates_reg_no_unique" UNIQUE("reg_no")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evaluation"."marks" (
	"normalisation_version" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"sheet_id" text NOT NULL,
	"key_id" integer NOT NULL,
	"quarters" integer NOT NULL,
	"wrong" integer NOT NULL,
	"normalised" double precision NOT NULL,
	CONSTRAINT "marks_normalisation_version_applicant_id_pk" PRIMARY KEY("normalisation_version","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."normalisation_runs" (
	"version" serial PRIMARY KEY NOT NULL,
	"key_ids" jsonb NOT NULL,
	"params" jsonb NOT NULL,
	"faults" jsonb,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evaluation"."objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"question_no" integer NOT NULL,
	"claimed_answer" text NOT NULL,
	"status" text NOT NULL,
	"payment_id" uuid,
	"decision_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "objections_applicant_id_shift_question_no_unique" UNIQUE("applicant_id","shift","question_no")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."outbox" (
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
CREATE TABLE "evaluation"."result_entries" (
	"revision_no" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"reg_no" text NOT NULL,
	"shift" integer NOT NULL,
	"quarters" integer NOT NULL,
	"normalised" double precision NOT NULL,
	"wrong" integer NOT NULL,
	"rank" integer NOT NULL,
	"selected" boolean NOT NULL,
	"department_code" text,
	"changed" boolean NOT NULL,
	CONSTRAINT "result_entries_revision_no_applicant_id_pk" PRIMARY KEY("revision_no","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."result_revisions" (
	"revision_no" integer PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
	"normalisation_version" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"is_correction" boolean NOT NULL,
	"snapshot_key" text NOT NULL,
	"checksum" text NOT NULL,
	"entry_count" integer NOT NULL,
	"departments_affected" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_revisions_request_id_unique" UNIQUE("request_id")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."score_run_chunks" (
	"run_id" uuid NOT NULL,
	"chunk_no" integer NOT NULL,
	"sheet_ids" text[] NOT NULL,
	"status" text NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "score_run_chunks_run_id_chunk_no_pk" PRIMARY KEY("run_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."score_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"key_id" integer NOT NULL,
	"status" text NOT NULL,
	"total_chunks" integer NOT NULL,
	"done_chunks" integer DEFAULT 0 NOT NULL,
	"auto_prepare" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "evaluation"."scores" (
	"sheet_id" text NOT NULL,
	"key_id" integer NOT NULL,
	"quarters" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"outcomes" text NOT NULL,
	"run_id" uuid,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scores_sheet_id_key_id_pk" PRIMARY KEY("sheet_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "evaluation"."sheets" (
	"id" text PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"hub_id" text NOT NULL,
	"sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"status" text NOT NULL,
	"issue" text,
	"reg_no" text,
	"applicant_id" uuid,
	"shift" integer,
	"answers" jsonb,
	"source" text,
	"upload_count" integer DEFAULT 1 NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	"reviewed_by" text,
	"claimed_by" text,
	"claimed_until" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "objections_shift_question_no_status_index" ON "evaluation"."objections" USING btree ("shift","question_no","status");--> statement-breakpoint
CREATE INDEX "outbox_seq_index" ON "evaluation"."outbox" USING btree ("seq") WHERE "evaluation"."outbox"."published_at" is null;--> statement-breakpoint
CREATE INDEX "result_entries_revision_no_rank_index" ON "evaluation"."result_entries" USING btree ("revision_no","rank");--> statement-breakpoint
CREATE INDEX "scores_key_id_index" ON "evaluation"."scores" USING btree ("key_id");--> statement-breakpoint
CREATE INDEX "sheets_status_index" ON "evaluation"."sheets" USING btree ("status");--> statement-breakpoint
CREATE INDEX "sheets_applicant_id_index" ON "evaluation"."sheets" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "sheets_batch_id_index" ON "evaluation"."sheets" USING btree ("batch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_read_sheet_per_candidate" ON "evaluation"."sheets" USING btree ("applicant_id","shift") WHERE status = 'read';