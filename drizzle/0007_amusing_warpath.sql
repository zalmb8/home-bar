CREATE TABLE "printed_guest_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"label" varchar(80) NOT NULL,
	"access_epoch" bigint NOT NULL,
	"created_by_user_id" uuid,
	"created_by_label" varchar(80) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_scanned_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "printed_guest_codes_label_check" CHECK (char_length("printed_guest_codes"."label") BETWEEN 1 AND 80),
	CONSTRAINT "printed_guest_codes_access_epoch_check" CHECK ("printed_guest_codes"."access_epoch" >= 1)
);
--> statement-breakpoint
ALTER TABLE "printed_guest_codes" ADD CONSTRAINT "printed_guest_codes_created_by_user_id_user_profiles_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_printed_guest_codes_sort" ON "printed_guest_codes" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_printed_guest_codes_unrevoked" ON "printed_guest_codes" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "printed_guest_codes"."revoked_at" IS NULL;