CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE TABLE "canonical_ingredients" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"direct_in_stock" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "canonical_ingredients_name_check" CHECK (char_length(btrim("canonical_ingredients"."name")) BETWEEN 1 AND 100),
	CONSTRAINT "canonical_ingredients_category_check" CHECK ("canonical_ingredients"."category" IN ('spirit', 'liqueur', 'fortified_wine', 'mixer', 'juice', 'syrup', 'bitters', 'garnish', 'other'))
);
--> statement-breakpoint
CREATE TABLE "cocktail_photos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cocktail_id" uuid NOT NULL,
	"is_hero" boolean DEFAULT false NOT NULL,
	"display_order" integer NOT NULL,
	"alt_text" text,
	"mime_type" text DEFAULT 'image/webp' NOT NULL,
	"thumb_width" integer NOT NULL,
	"thumb_height" integer NOT NULL,
	"thumb_byte_size" integer NOT NULL,
	"detail_width" integer NOT NULL,
	"detail_height" integer NOT NULL,
	"detail_byte_size" integer NOT NULL,
	"display_width" integer NOT NULL,
	"display_height" integer NOT NULL,
	"display_byte_size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cocktail_photos_cocktail_display_order_uniq" UNIQUE("cocktail_id","display_order") DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "cocktail_photos_display_order_check" CHECK ("cocktail_photos"."display_order" >= 0),
	CONSTRAINT "cocktail_photos_alt_text_check" CHECK ("cocktail_photos"."alt_text" IS NULL OR char_length(btrim("cocktail_photos"."alt_text")) BETWEEN 1 AND 200),
	CONSTRAINT "cocktail_photos_mime_type_check" CHECK ("cocktail_photos"."mime_type" = 'image/webp'),
	CONSTRAINT "cocktail_photos_thumb_width_check" CHECK ("cocktail_photos"."thumb_width" > 0 AND "cocktail_photos"."thumb_width" <= 640),
	CONSTRAINT "cocktail_photos_thumb_height_check" CHECK ("cocktail_photos"."thumb_height" > 0 AND "cocktail_photos"."thumb_height" <= 640),
	CONSTRAINT "cocktail_photos_thumb_byte_size_check" CHECK ("cocktail_photos"."thumb_byte_size" > 0),
	CONSTRAINT "cocktail_photos_detail_width_check" CHECK ("cocktail_photos"."detail_width" > 0 AND "cocktail_photos"."detail_width" <= 1200),
	CONSTRAINT "cocktail_photos_detail_height_check" CHECK ("cocktail_photos"."detail_height" > 0 AND "cocktail_photos"."detail_height" <= 1200),
	CONSTRAINT "cocktail_photos_detail_byte_size_check" CHECK ("cocktail_photos"."detail_byte_size" > 0),
	CONSTRAINT "cocktail_photos_display_width_check" CHECK ("cocktail_photos"."display_width" > 0 AND "cocktail_photos"."display_width" <= 2048),
	CONSTRAINT "cocktail_photos_display_height_check" CHECK ("cocktail_photos"."display_height" > 0 AND "cocktail_photos"."display_height" <= 2048),
	CONSTRAINT "cocktail_photos_display_byte_size_check" CHECK ("cocktail_photos"."display_byte_size" > 0)
);
--> statement-breakpoint
CREATE TABLE "cocktails" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"preparation_steps" text[] NOT NULL,
	"preparation_notes" text,
	"attribution" text,
	"base_spirit" text,
	"flavor_profiles" text[] DEFAULT '{}'::text[] NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cocktails_name_check" CHECK (char_length(btrim("cocktails"."name")) BETWEEN 1 AND 120),
	CONSTRAINT "cocktails_description_check" CHECK ("cocktails"."description" IS NULL OR char_length(btrim("cocktails"."description")) BETWEEN 1 AND 500),
	CONSTRAINT "cocktails_preparation_steps_check" CHECK (cardinality("cocktails"."preparation_steps") BETWEEN 1 AND 30),
	CONSTRAINT "cocktails_preparation_notes_check" CHECK ("cocktails"."preparation_notes" IS NULL OR char_length(btrim("cocktails"."preparation_notes")) BETWEEN 1 AND 1000),
	CONSTRAINT "cocktails_attribution_check" CHECK ("cocktails"."attribution" IS NULL OR char_length(btrim("cocktails"."attribution")) BETWEEN 1 AND 200),
	CONSTRAINT "cocktails_base_spirit_check" CHECK ("cocktails"."base_spirit" IS NULL OR (char_length("cocktails"."base_spirit") BETWEEN 1 AND 50 AND "cocktails"."base_spirit" = LOWER(BTRIM("cocktails"."base_spirit")))),
	CONSTRAINT "cocktails_flavor_profiles_check" CHECK (cardinality("cocktails"."flavor_profiles") <= 10),
	CONSTRAINT "cocktails_tags_check" CHECK (cardinality("cocktails"."tags") <= 15)
);
--> statement-breakpoint
CREATE TABLE "recipe_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cocktail_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"pinned_bottle_id" uuid,
	"quantity" numeric(8, 3),
	"unit" text NOT NULL,
	"preparation_note" text,
	"is_required" boolean DEFAULT true NOT NULL,
	"display_order" integer NOT NULL,
	CONSTRAINT "recipe_items_unit_check" CHECK (char_length(btrim("recipe_items"."unit")) BETWEEN 1 AND 32),
	CONSTRAINT "recipe_items_preparation_note_check" CHECK ("recipe_items"."preparation_note" IS NULL OR char_length(btrim("recipe_items"."preparation_note")) BETWEEN 1 AND 150),
	CONSTRAINT "recipe_items_display_order_check" CHECK ("recipe_items"."display_order" >= 0),
	CONSTRAINT "recipe_items_quantity_unit_chk" CHECK (("recipe_items"."quantity" IS NOT NULL AND "recipe_items"."quantity" > 0) OR ("recipe_items"."quantity" IS NULL AND LOWER(BTRIM("recipe_items"."unit")) IN ('top', 'rinse', 'to taste', 'garnish')))
);
--> statement-breakpoint
CREATE TABLE "stocked_bottles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"brand_name" text NOT NULL,
	"in_stock" boolean DEFAULT true NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stocked_bottles_id_ingredient_id_uniq" UNIQUE("id","ingredient_id"),
	CONSTRAINT "stocked_bottles_brand_name_check" CHECK (char_length(btrim("stocked_bottles"."brand_name")) BETWEEN 1 AND 120),
	CONSTRAINT "stocked_bottles_note_check" CHECK ("stocked_bottles"."note" IS NULL OR char_length(btrim("stocked_bottles"."note")) BETWEEN 1 AND 200)
);
--> statement-breakpoint
ALTER TABLE "cocktail_photos" ADD CONSTRAINT "cocktail_photos_cocktail_id_cocktails_id_fk" FOREIGN KEY ("cocktail_id") REFERENCES "public"."cocktails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_items" ADD CONSTRAINT "recipe_items_cocktail_id_cocktails_id_fk" FOREIGN KEY ("cocktail_id") REFERENCES "public"."cocktails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_items" ADD CONSTRAINT "recipe_items_ingredient_id_fkey" FOREIGN KEY ("ingredient_id") REFERENCES "public"."canonical_ingredients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recipe_items" ADD CONSTRAINT "recipe_items_pinned_bottle_fk" FOREIGN KEY ("pinned_bottle_id","ingredient_id") REFERENCES "public"."stocked_bottles"("id","ingredient_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stocked_bottles" ADD CONSTRAINT "stocked_bottles_ingredient_id_canonical_ingredients_id_fk" FOREIGN KEY ("ingredient_id") REFERENCES "public"."canonical_ingredients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "canonical_ingredients_name_lower_uniq" ON "canonical_ingredients" USING btree (LOWER(BTRIM("name")));--> statement-breakpoint
CREATE INDEX "canonical_ingredients_name_trgm_idx" ON "canonical_ingredients" USING gin ("name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "canonical_ingredients_category_name_idx" ON "canonical_ingredients" USING btree ("category","name");--> statement-breakpoint
CREATE UNIQUE INDEX "cocktail_photos_one_hero_per_cocktail_uniq" ON "cocktail_photos" USING btree ("cocktail_id") WHERE "cocktail_photos"."is_hero" = true;--> statement-breakpoint
CREATE INDEX "cocktail_photos_cocktail_order_tiebreak_idx" ON "cocktail_photos" USING btree ("cocktail_id","display_order","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "cocktails_name_lower_uniq" ON "cocktails" USING btree (LOWER(BTRIM("name")));--> statement-breakpoint
CREATE INDEX "cocktails_name_trgm_idx" ON "cocktails" USING gin ("name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "cocktails_description_trgm_idx" ON "cocktails" USING gin ("description" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "cocktails_attribution_trgm_idx" ON "cocktails" USING gin ("attribution" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "cocktails_flavor_profiles_gin_idx" ON "cocktails" USING gin ("flavor_profiles");--> statement-breakpoint
CREATE INDEX "cocktails_tags_gin_idx" ON "cocktails" USING gin ("tags");--> statement-breakpoint
CREATE INDEX "cocktails_base_spirit_idx" ON "cocktails" USING btree ("base_spirit");--> statement-breakpoint
CREATE INDEX "recipe_items_cocktail_order_idx" ON "recipe_items" USING btree ("cocktail_id","display_order","id");--> statement-breakpoint
CREATE INDEX "recipe_items_ingredient_id_idx" ON "recipe_items" USING btree ("ingredient_id");--> statement-breakpoint
CREATE INDEX "recipe_items_pinned_bottle_id_idx" ON "recipe_items" USING btree ("pinned_bottle_id") WHERE "recipe_items"."pinned_bottle_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "stocked_bottles_ingredient_brand_lower_uniq" ON "stocked_bottles" USING btree ("ingredient_id",LOWER(BTRIM("brand_name")));--> statement-breakpoint
CREATE INDEX "stocked_bottles_brand_name_trgm_idx" ON "stocked_bottles" USING gin ("brand_name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "stocked_bottles_note_trgm_idx" ON "stocked_bottles" USING gin ("note" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "stocked_bottles_ingredient_in_stock_idx" ON "stocked_bottles" USING btree ("ingredient_id","in_stock");