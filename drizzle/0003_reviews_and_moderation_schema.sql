CREATE TABLE "review_hides" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cocktail_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"hidden_at" timestamp with time zone DEFAULT now() NOT NULL,
	"hidden_by_actor_type" varchar(16) NOT NULL,
	"hidden_by_user_id" uuid,
	"hidden_by_api_token_id" uuid,
	"reason" text,
	CONSTRAINT "uq_review_hides_cocktail_author" UNIQUE("cocktail_id","author_user_id"),
	CONSTRAINT "chk_review_hides_actor_type" CHECK ("review_hides"."hidden_by_actor_type" IN ('cohost', 'api_token')),
	CONSTRAINT "chk_review_hides_moderator_attribution" CHECK (("review_hides"."hidden_by_actor_type" = 'cohost' AND "review_hides"."hidden_by_api_token_id" IS NULL) OR ("review_hides"."hidden_by_actor_type" = 'api_token' AND "review_hides"."hidden_by_user_id" IS NULL)),
	CONSTRAINT "chk_review_hides_reason_length" CHECK ("review_hides"."reason" IS NULL OR char_length("review_hides"."reason") BETWEEN 1 AND 250)
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"cocktail_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"rating_half_stars" smallint NOT NULL,
	"comment" text,
	"visibility" varchar(16) DEFAULT 'visible' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_reviews_cocktail_author" UNIQUE("cocktail_id","author_user_id"),
	CONSTRAINT "chk_reviews_rating_half_stars" CHECK ("reviews"."rating_half_stars" BETWEEN 2 AND 10),
	CONSTRAINT "chk_reviews_comment_length" CHECK ("reviews"."comment" IS NULL OR char_length("reviews"."comment") BETWEEN 1 AND 1000),
	CONSTRAINT "chk_reviews_visibility" CHECK ("reviews"."visibility" IN ('visible', 'hidden'))
);
--> statement-breakpoint
ALTER TABLE "review_hides" ADD CONSTRAINT "review_hides_cocktail_id_fkey" FOREIGN KEY ("cocktail_id") REFERENCES "public"."cocktails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_hides" ADD CONSTRAINT "review_hides_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "public"."user_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_hides" ADD CONSTRAINT "review_hides_hidden_by_user_id_fkey" FOREIGN KEY ("hidden_by_user_id") REFERENCES "public"."user_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_hides" ADD CONSTRAINT "review_hides_hidden_by_api_token_id_fkey" FOREIGN KEY ("hidden_by_api_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_cocktail_id_fkey" FOREIGN KEY ("cocktail_id") REFERENCES "public"."cocktails"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "public"."user_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_review_hides_author" ON "review_hides" USING btree ("author_user_id");--> statement-breakpoint
CREATE INDEX "idx_review_hides_hidden_at" ON "review_hides" USING btree ("hidden_at" DESC NULLS FIRST,"id");--> statement-breakpoint
CREATE INDEX "idx_reviews_cocktail_visible" ON "reviews" USING btree ("cocktail_id","updated_at" DESC NULLS FIRST,"id") WHERE "reviews"."visibility" = 'visible';--> statement-breakpoint
CREATE INDEX "idx_reviews_moderation_queue" ON "reviews" USING btree ("visibility","updated_at" DESC NULLS FIRST,"id");--> statement-breakpoint
CREATE INDEX "idx_reviews_author" ON "reviews" USING btree ("author_user_id");