CREATE SCHEMA "notification";
--> statement-breakpoint
CREATE TABLE "notification"."contacts" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"reg_no" text NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification"."department_deliveries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"department_code" text NOT NULL,
	"revision_no" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "department_deliveries_event_id_unique" UNIQUE("event_id"),
	CONSTRAINT "department_deliveries_department_code_revision_no_unique" UNIQUE("department_code","revision_no")
);
--> statement-breakpoint
CREATE TABLE "notification"."department_selections" (
	"revision_no" integer NOT NULL,
	"department_code" text NOT NULL,
	"selected" jsonb NOT NULL,
	CONSTRAINT "department_selections_revision_no_department_code_unique" UNIQUE("revision_no","department_code")
);
--> statement-breakpoint
CREATE TABLE "notification"."inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification"."messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"dedupe_key" text NOT NULL,
	"kind" text NOT NULL,
	"channel" text NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"attempt_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"queued_at" timestamp with time zone,
	"fallback_of" uuid,
	"vendor_ref" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "once_per_channel" UNIQUE("dedupe_key","channel")
);
--> statement-breakpoint
CREATE TABLE "notification"."outbox" (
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
CREATE INDEX "department_deliveries_status_next_attempt_at_index" ON "notification"."department_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "messages_status_due_at_index" ON "notification"."messages" USING btree ("status","due_at");--> statement-breakpoint
CREATE INDEX "messages_status_channel_attempt_at_index" ON "notification"."messages" USING btree ("status","channel","attempt_at");--> statement-breakpoint
CREATE INDEX "messages_applicant_id_index" ON "notification"."messages" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "outbox_seq_index" ON "notification"."outbox" USING btree ("seq") WHERE "notification"."outbox"."published_at" is null;