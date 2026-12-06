CREATE SCHEMA "payment";
--> statement-breakpoint
CREATE TABLE "payment"."fee_accounts" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"fee_waived" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment"."gateway_callbacks" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"gateway_order_id" text,
	"body" jsonb NOT NULL,
	"signature_ok" boolean NOT NULL,
	"outcome" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment"."inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment"."objection_refs" (
	"objection_id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"upheld" boolean
);
--> statement-breakpoint
CREATE TABLE "payment"."outbox" (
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
CREATE TABLE "payment"."payments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"ref_id" uuid,
	"amount" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_order_id" text,
	"gateway_txn_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_checked_at" timestamp with time zone,
	"captured_at" timestamp with time zone,
	CONSTRAINT "payments_gateway_order_id_unique" UNIQUE("gateway_order_id")
);
--> statement-breakpoint
CREATE TABLE "payment"."refunds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"applicant_id" uuid NOT NULL,
	"objection_id" uuid,
	"amount" integer NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"gateway_refund_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "refunds_payment_id_unique" UNIQUE("payment_id")
);
--> statement-breakpoint
CREATE INDEX "outbox_seq_index" ON "payment"."outbox" USING btree ("seq") WHERE "payment"."outbox"."published_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "one_live_exam_fee" ON "payment"."payments" USING btree ("applicant_id") WHERE purpose = 'exam_fee' and status in ('created', 'pending', 'captured');--> statement-breakpoint
CREATE UNIQUE INDEX "one_live_objection_fee" ON "payment"."payments" USING btree ("ref_id") WHERE purpose = 'objection' and status in ('created', 'pending', 'captured');--> statement-breakpoint
CREATE INDEX "payments_status_updated_at_index" ON "payment"."payments" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "payments_applicant_id_index" ON "payment"."payments" USING btree ("applicant_id");