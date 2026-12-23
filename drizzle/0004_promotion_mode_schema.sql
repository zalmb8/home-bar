CREATE TABLE "promotion_cocktail_overrides" (
	"cocktail_id" uuid PRIMARY KEY NOT NULL,
	"override_type" varchar(16) NOT NULL,
	"pin_order" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_promotion_cocktail_overrides_type" CHECK ("promotion_cocktail_overrides"."override_type" IN ('pinned', 'excluded')),
	CONSTRAINT "chk_promotion_cocktail_overrides_pin_order" CHECK (("promotion_cocktail_overrides"."override_type" = 'pinned' AND "promotion_cocktail_overrides"."pin_order" IS NOT NULL AND "promotion_cocktail_overrides"."pin_order" >= 0) OR ("promotion_cocktail_overrides"."override_type" = 'excluded' AND "promotion_cocktail_overrides"."pin_order" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "promotion_mode_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"slide_duration_seconds" integer DEFAULT 15 NOT NULL,
	"rotate_comments_within_slide" boolean DEFAULT true NOT NULL,
	"comment_rotation_seconds" integer DEFAULT 5 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_promotion_mode_settings_singleton" CHECK ("promotion_mode_settings"."id" = 1),
	CONSTRAINT "chk_promotion_mode_settings_slide_duration" CHECK ("promotion_mode_settings"."slide_duration_seconds" BETWEEN 5 AND 60),
	CONSTRAINT "chk_promotion_mode_settings_comment_rotation" CHECK ("promotion_mode_settings"."comment_rotation_seconds" BETWEEN 3 AND 20)
);
--> statement-breakpoint
ALTER TABLE "promotion_cocktail_overrides" ADD CONSTRAINT "promotion_cocktail_overrides_cocktail_id_cocktails_id_fk" FOREIGN KEY ("cocktail_id") REFERENCES "public"."cocktails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_promotion_overrides_type_order" ON "promotion_cocktail_overrides" USING btree ("override_type","pin_order","cocktail_id");
--> statement-breakpoint
INSERT INTO promotion_mode_settings (
  id,
  slide_duration_seconds,
  rotate_comments_within_slide,
  comment_rotation_seconds
)
VALUES (1, 15, true, 5)
ON CONFLICT (id) DO NOTHING;
