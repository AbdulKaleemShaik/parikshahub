CREATE SCHEMA "applicant";
--> statement-breakpoint
CREATE SEQUENCE "applicant"."reg_no_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "applicant"."applicants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"reg_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"phone" text NOT NULL,
	"email" text,
	"district_prefs" integer[] NOT NULL,
	"needs_ground_floor" boolean DEFAULT false NOT NULL,
	"needs_scribe" boolean DEFAULT false NOT NULL,
	"waiver_category" text DEFAULT 'none' NOT NULL,
	"fee_status" text NOT NULL,
	"photo_key" text,
	"photo_version" integer DEFAULT 0 NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "applicants_reg_no_unique" UNIQUE("reg_no"),
	CONSTRAINT "applicants_phone_unique" UNIQUE("phone")
);
--> statement-breakpoint
CREATE TABLE "applicant"."inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "applicant"."outbox" (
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
CREATE TABLE "applicant"."users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" text NOT NULL,
	"display_name" text NOT NULL,
	"applicant_id" uuid,
	"department_code" text,
	"hub_id" text,
	CONSTRAINT "users_username_unique" UNIQUE("username")
);
--> statement-breakpoint
CREATE INDEX "applicants_submitted_at_index" ON "applicant"."applicants" USING btree ("submitted_at");--> statement-breakpoint
CREATE INDEX "outbox_seq_index" ON "applicant"."outbox" USING btree ("seq") WHERE "applicant"."outbox"."published_at" is null;