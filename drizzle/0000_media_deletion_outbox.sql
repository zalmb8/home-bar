CREATE TABLE "media_deletion_outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"object_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_retry_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_deletion_outbox_object_key_unique" UNIQUE("object_key"),
	CONSTRAINT "media_deletion_outbox_attempts_check" CHECK ("media_deletion_outbox"."attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX "idx_media_deletion_outbox_next_retry_at" ON "media_deletion_outbox" USING btree ("next_retry_at","created_at");