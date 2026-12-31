CREATE TABLE "catalog_feature_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"featured_cocktail_id" uuid,
	"featured_note" text,
	"show_favourites_shelf" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_catalog_feature_settings_singleton" CHECK ("catalog_feature_settings"."id" = 1),
	CONSTRAINT "chk_catalog_feature_settings_note_length" CHECK ("catalog_feature_settings"."featured_note" IS NULL OR char_length(btrim("catalog_feature_settings"."featured_note")) BETWEEN 1 AND 120)
);
--> statement-breakpoint
ALTER TABLE "catalog_feature_settings" ADD CONSTRAINT "catalog_feature_settings_featured_cocktail_id_cocktails_id_fk" FOREIGN KEY ("featured_cocktail_id") REFERENCES "public"."cocktails"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_catalog_feature_settings_featured_cocktail" ON "catalog_feature_settings" USING btree ("featured_cocktail_id");--> statement-breakpoint
INSERT INTO "catalog_feature_settings" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
