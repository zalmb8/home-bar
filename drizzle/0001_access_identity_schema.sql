CREATE TABLE "api_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"token_prefix" char(8) NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"label" varchar(80) NOT NULL,
	"scope" varchar(16) NOT NULL,
	"deployment_gen" varchar(64) NOT NULL,
	"created_by_user_id" uuid,
	"created_by_display_name" varchar(120) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_reason" varchar(32),
	CONSTRAINT "api_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "api_tokens_token_hash_check" CHECK (octet_length("api_tokens"."token_hash") = 32),
	CONSTRAINT "api_tokens_scope_check" CHECK ("api_tokens"."scope" IN ('read', 'write', 'admin')),
	CONSTRAINT "api_tokens_revoked_reason_check" CHECK ("api_tokens"."revoked_reason" IS NULL OR "api_tokens"."revoked_reason" IN ('individual', 'revoke_all', 'deployment_kill_switch', 'cli_revoke_all'))
);
--> statement-breakpoint
CREATE TABLE "display_pairing_codes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code_hash" "bytea" NOT NULL,
	"poll_secret_hash" "bytea" NOT NULL,
	"status" varchar(16) NOT NULL,
	"display_session_id" uuid,
	"handoff_ciphertext" "bytea",
	"handoff_nonce" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"approved_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	CONSTRAINT "display_pairing_codes_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "display_pairing_codes_poll_secret_hash_unique" UNIQUE("poll_secret_hash"),
	CONSTRAINT "display_pairing_codes_code_hash_check" CHECK (octet_length("display_pairing_codes"."code_hash") = 32),
	CONSTRAINT "display_pairing_codes_poll_secret_hash_check" CHECK (octet_length("display_pairing_codes"."poll_secret_hash") = 32),
	CONSTRAINT "display_pairing_codes_status_check" CHECK ("display_pairing_codes"."status" IN ('pending', 'approved', 'claimed', 'expired')),
	CONSTRAINT "display_pairing_codes_handoff_nonce_check" CHECK ("display_pairing_codes"."handoff_nonce" IS NULL OR octet_length("display_pairing_codes"."handoff_nonce") = 12)
);
--> statement-breakpoint
CREATE TABLE "guest_access_policy" (
	"id" integer PRIMARY KEY NOT NULL,
	"access_epoch" bigint NOT NULL,
	"house_code_hash" text NOT NULL,
	"house_code_ciphertext" "bytea" NOT NULL,
	"house_code_nonce" "bytea" NOT NULL,
	"rotated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_by_actor_type" varchar(32) NOT NULL,
	"rotated_by_actor_id" uuid,
	"rotated_by_label" varchar(80) NOT NULL,
	CONSTRAINT "guest_access_policy_id_check" CHECK ("guest_access_policy"."id" = 1),
	CONSTRAINT "guest_access_policy_access_epoch_check" CHECK ("guest_access_policy"."access_epoch" >= 1),
	CONSTRAINT "guest_access_policy_house_code_nonce_check" CHECK (octet_length("guest_access_policy"."house_code_nonce") = 12),
	CONSTRAINT "guest_access_policy_rotated_by_actor_type_check" CHECK ("guest_access_policy"."rotated_by_actor_type" IN ('cohost_browser', 'api_token', 'bootstrap'))
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"actor_key" varchar(128) NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"method" varchar(16) NOT NULL,
	"path" varchar(255) NOT NULL,
	"request_sha256" "bytea" NOT NULL,
	"status_code" integer NOT NULL,
	"response_body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "idempotency_keys_actor_key_idempotency_key_pk" PRIMARY KEY("actor_key","idempotency_key"),
	CONSTRAINT "idempotency_keys_request_sha256_check" CHECK (octet_length("idempotency_keys"."request_sha256") = 32)
);
--> statement-breakpoint
CREATE TABLE "promotion_display_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"label" varchar(80),
	"paired_by_actor_type" varchar(32) NOT NULL,
	"paired_by_actor_id" uuid,
	"paired_by_label" varchar(80) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_check_in_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_reason" varchar(32),
	CONSTRAINT "promotion_display_sessions_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "promotion_display_sessions_token_hash_check" CHECK (octet_length("promotion_display_sessions"."token_hash") = 32),
	CONSTRAINT "promotion_display_sessions_paired_by_actor_type_check" CHECK ("promotion_display_sessions"."paired_by_actor_type" IN ('cohost_browser', 'api_token')),
	CONSTRAINT "promotion_display_sessions_revoked_reason_check" CHECK ("promotion_display_sessions"."revoked_reason" IS NULL OR "promotion_display_sessions"."revoked_reason" IN ('individual', 'revoke_all'))
);
--> statement-breakpoint
CREATE TABLE "rate_limit_buckets" (
	"bucket_key" varchar(160) PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"blocked_until" timestamp with time zone,
	CONSTRAINT "rate_limit_buckets_count_check" CHECK ("rate_limit_buckets"."count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "user_profiles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"google_sub" varchar(255) NOT NULL,
	"display_name" varchar(120) NOT NULL,
	"verified_email" varchar(320),
	"avatar_hash16" char(16),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_profiles_google_sub_unique" UNIQUE("google_sub"),
	CONSTRAINT "user_profiles_avatar_hash16_check" CHECK ("user_profiles"."avatar_hash16" IS NULL OR "user_profiles"."avatar_hash16" ~ '^[0-9a-f]{16}$')
);
--> statement-breakpoint
CREATE TABLE "user_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_profile_id" uuid NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"deployment_gen" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "user_sessions_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "user_sessions_token_hash_check" CHECK (octet_length("user_sessions"."token_hash") = 32)
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_created_by_user_id_user_profiles_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "display_pairing_codes" ADD CONSTRAINT "display_pairing_codes_display_session_id_promotion_display_sessions_id_fk" FOREIGN KEY ("display_session_id") REFERENCES "public"."promotion_display_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_profile_id_user_profiles_id_fk" FOREIGN KEY ("user_profile_id") REFERENCES "public"."user_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_api_tokens_sort" ON "api_tokens" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_api_tokens_creator" ON "api_tokens" USING btree ("created_by_user_id");--> statement-breakpoint
CREATE INDEX "idx_api_tokens_unrevoked_gen" ON "api_tokens" USING btree ("deployment_gen") WHERE "api_tokens"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_display_pairing_codes_status_expires" ON "display_pairing_codes" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "idx_idempotency_keys_expires_at" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_promotion_display_sessions_sort" ON "promotion_display_sessions" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "idx_promotion_display_sessions_unrevoked" ON "promotion_display_sessions" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "promotion_display_sessions"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_rate_limit_buckets_window_start" ON "rate_limit_buckets" USING btree ("window_start");--> statement-breakpoint
CREATE INDEX "idx_user_sessions_user_profile_id" ON "user_sessions" USING btree ("user_profile_id");--> statement-breakpoint
CREATE INDEX "idx_user_sessions_active_gen" ON "user_sessions" USING btree ("deployment_gen") WHERE "user_sessions"."revoked_at" IS NULL;