// Ephemeral PostgreSQL 16 databases for the VER-001 integration suites (not a test file).
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL must point at the disposable postgres_test server");
  return url;
}

export function urlForDatabase(name: string): string {
  const url = new URL(testDatabaseUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

async function admin(statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: urlForDatabase("postgres") });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

export interface EphemeralDb {
  name: string;
  url: string;
  drop(): Promise<void>;
}

export async function createEphemeralDb(prefix: string): Promise<EphemeralDb> {
  const name = `${prefix}_${randomBytes(6).toString("hex")}`;
  await admin(`CREATE DATABASE ${name}`);
  return { name, url: urlForDatabase(name), drop: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`) };
}

export async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/**
 * Real migrations first, then the fixture DDL for the tables EPC-002..006 have not migrated yet.
 * Each group is skipped once its migration exists, so the epics can land one at a time.
 */
export async function provisionCanonicalSchema(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
    for (const [sentinel, ddl] of FIXTURE_GROUPS) {
      const { rows } = await pool.query("SELECT to_regclass($1) AS found", [`public.${sentinel}`]);
      if (rows[0].found === null) await pool.query(ddl);
    }
  } finally {
    await pool.end();
  }
}

export const RESTORABLE_TABLES = [
  "user_profiles",
  "canonical_ingredients",
  "stocked_bottles",
  "cocktails",
  "recipe_items",
  "cocktail_photos",
  "reviews",
  "review_hides",
  "promotion_mode_settings",
  "promotion_cocktail_overrides",
] as const;

export const EXCLUDED_TABLES = [
  "guest_access_policy",
  "user_sessions",
  "display_pairing_codes",
  "promotion_display_sessions",
  "api_tokens",
  "rate_limit_buckets",
  "idempotency_keys",
  "media_deletion_outbox",
] as const;

// DOM-001..DOM-006 with the physical names of STR-006, STR-018, STR-025 and STR-030.
// media_deletion_outbox is not here: it comes from the real STR-004 migration.
const ACCESS_DDL = `
CREATE TABLE user_profiles (
  id uuid PRIMARY KEY,
  google_sub varchar(255) NOT NULL UNIQUE,
  display_name varchar(120) NOT NULL,
  verified_email varchar(320),
  avatar_hash16 char(16) CHECK (avatar_hash16 IS NULL OR avatar_hash16 ~ '^[0-9a-f]{16}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_sessions (
  id uuid PRIMARY KEY,
  user_profile_id uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  deployment_gen varchar(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX idx_user_sessions_user_profile_id ON user_sessions (user_profile_id);
CREATE INDEX idx_user_sessions_active_gen ON user_sessions (deployment_gen) WHERE revoked_at IS NULL;

CREATE TABLE guest_access_policy (
  id integer PRIMARY KEY CHECK (id = 1),
  access_epoch bigint NOT NULL CHECK (access_epoch >= 1),
  house_code_hash text NOT NULL,
  house_code_ciphertext bytea NOT NULL,
  house_code_nonce bytea NOT NULL CHECK (octet_length(house_code_nonce) = 12),
  rotated_at timestamptz NOT NULL DEFAULT now(),
  rotated_by_actor_type varchar(32) NOT NULL CHECK (rotated_by_actor_type IN ('cohost_browser', 'api_token', 'bootstrap')),
  rotated_by_actor_id uuid,
  rotated_by_label varchar(80) NOT NULL
);

CREATE TABLE promotion_display_sessions (
  id uuid PRIMARY KEY,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  label varchar(80),
  paired_by_actor_type varchar(32) NOT NULL CHECK (paired_by_actor_type IN ('cohost_browser', 'api_token')),
  paired_by_actor_id uuid,
  paired_by_label varchar(80) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_check_in_at timestamptz,
  revoked_at timestamptz,
  revoked_reason varchar(32) CHECK (revoked_reason IS NULL OR revoked_reason IN ('individual', 'revoke_all'))
);
CREATE INDEX idx_promotion_display_sessions_sort ON promotion_display_sessions (created_at DESC, id DESC);
CREATE INDEX idx_promotion_display_sessions_unrevoked ON promotion_display_sessions (created_at DESC, id DESC) WHERE revoked_at IS NULL;

CREATE TABLE display_pairing_codes (
  id uuid PRIMARY KEY,
  code_hash bytea NOT NULL UNIQUE CHECK (octet_length(code_hash) = 32),
  poll_secret_hash bytea NOT NULL UNIQUE CHECK (octet_length(poll_secret_hash) = 32),
  status varchar(16) NOT NULL CHECK (status IN ('pending', 'approved', 'claimed', 'expired')),
  display_session_id uuid REFERENCES promotion_display_sessions(id) ON DELETE SET NULL,
  handoff_ciphertext bytea,
  handoff_nonce bytea CHECK (handoff_nonce IS NULL OR octet_length(handoff_nonce) = 12),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  approved_at timestamptz,
  claimed_at timestamptz
);
CREATE INDEX idx_display_pairing_codes_status_expires ON display_pairing_codes (status, expires_at);

CREATE TABLE api_tokens (
  id uuid PRIMARY KEY,
  token_prefix char(8) NOT NULL,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  label varchar(80) NOT NULL,
  scope varchar(16) NOT NULL CHECK (scope IN ('read', 'write', 'admin')),
  deployment_gen varchar(64) NOT NULL,
  created_by_user_id uuid REFERENCES user_profiles(id) ON DELETE SET NULL,
  created_by_display_name varchar(120) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_reason varchar(32) CHECK (revoked_reason IS NULL OR revoked_reason IN ('individual', 'revoke_all', 'deployment_kill_switch', 'cli_revoke_all'))
);
CREATE INDEX idx_api_tokens_sort ON api_tokens (created_at DESC, id DESC);
CREATE INDEX idx_api_tokens_creator ON api_tokens (created_by_user_id);
CREATE INDEX idx_api_tokens_unrevoked_gen ON api_tokens (deployment_gen) WHERE revoked_at IS NULL;

CREATE TABLE rate_limit_buckets (
  bucket_key varchar(160) PRIMARY KEY,
  count integer NOT NULL CHECK (count >= 0),
  window_start timestamptz NOT NULL,
  blocked_until timestamptz
);
CREATE INDEX idx_rate_limit_buckets_window_start ON rate_limit_buckets (window_start);

CREATE TABLE idempotency_keys (
  actor_key varchar(128) NOT NULL,
  idempotency_key varchar(128) NOT NULL,
  method varchar(16) NOT NULL,
  path varchar(255) NOT NULL,
  request_sha256 bytea NOT NULL CHECK (octet_length(request_sha256) = 32),
  status_code integer NOT NULL,
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (actor_key, idempotency_key)
);
CREATE INDEX idx_idempotency_keys_expires_at ON idempotency_keys (expires_at);
`;

const CATALOG_DDL = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE canonical_ingredients (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  category text NOT NULL CHECK (category IN ('spirit','liqueur','fortified_wine','mixer','juice','syrup','bitters','garnish','other')),
  direct_in_stock boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX canonical_ingredients_name_lower_uniq ON canonical_ingredients (LOWER(BTRIM(name)));
CREATE INDEX canonical_ingredients_name_trgm_idx ON canonical_ingredients USING GIN (name gin_trgm_ops);
CREATE INDEX canonical_ingredients_category_name_idx ON canonical_ingredients (category, name);

CREATE TABLE stocked_bottles (
  id uuid PRIMARY KEY,
  ingredient_id uuid NOT NULL REFERENCES canonical_ingredients(id) ON DELETE RESTRICT,
  brand_name text NOT NULL CHECK (char_length(btrim(brand_name)) BETWEEN 1 AND 120),
  in_stock boolean NOT NULL DEFAULT true,
  note text CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stocked_bottles_id_ingredient_id_uniq UNIQUE (id, ingredient_id)
);
CREATE UNIQUE INDEX stocked_bottles_ingredient_brand_lower_uniq ON stocked_bottles (ingredient_id, LOWER(BTRIM(brand_name)));
CREATE INDEX stocked_bottles_brand_name_trgm_idx ON stocked_bottles USING GIN (brand_name gin_trgm_ops);
CREATE INDEX stocked_bottles_note_trgm_idx ON stocked_bottles USING GIN (note gin_trgm_ops);
CREATE INDEX stocked_bottles_ingredient_in_stock_idx ON stocked_bottles (ingredient_id, in_stock);

CREATE TABLE cocktails (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR char_length(btrim(description)) BETWEEN 1 AND 500),
  preparation_steps text[] NOT NULL CHECK (cardinality(preparation_steps) BETWEEN 1 AND 30),
  preparation_notes text CHECK (preparation_notes IS NULL OR char_length(btrim(preparation_notes)) BETWEEN 1 AND 1000),
  attribution text CHECK (attribution IS NULL OR char_length(btrim(attribution)) BETWEEN 1 AND 200),
  base_spirit text CHECK (base_spirit IS NULL OR (char_length(base_spirit) BETWEEN 1 AND 50 AND base_spirit = LOWER(BTRIM(base_spirit)))),
  flavor_profiles text[] NOT NULL DEFAULT '{}'::text[] CHECK (cardinality(flavor_profiles) <= 10),
  tags text[] NOT NULL DEFAULT '{}'::text[] CHECK (cardinality(tags) <= 15),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX cocktails_name_lower_uniq ON cocktails (LOWER(BTRIM(name)));
CREATE INDEX cocktails_name_trgm_idx ON cocktails USING GIN (name gin_trgm_ops);
CREATE INDEX cocktails_description_trgm_idx ON cocktails USING GIN (description gin_trgm_ops);
CREATE INDEX cocktails_attribution_trgm_idx ON cocktails USING GIN (attribution gin_trgm_ops);
CREATE INDEX cocktails_flavor_profiles_gin_idx ON cocktails USING GIN (flavor_profiles);
CREATE INDEX cocktails_tags_gin_idx ON cocktails USING GIN (tags);
CREATE INDEX cocktails_base_spirit_idx ON cocktails (base_spirit);

CREATE TABLE recipe_items (
  id uuid PRIMARY KEY,
  cocktail_id uuid NOT NULL REFERENCES cocktails(id) ON DELETE CASCADE,
  ingredient_id uuid NOT NULL,
  pinned_bottle_id uuid,
  quantity numeric(8,3),
  unit text NOT NULL CHECK (char_length(btrim(unit)) BETWEEN 1 AND 32),
  preparation_note text CHECK (preparation_note IS NULL OR char_length(btrim(preparation_note)) BETWEEN 1 AND 150),
  is_required boolean NOT NULL DEFAULT true,
  display_order integer NOT NULL CHECK (display_order >= 0),
  CONSTRAINT recipe_items_ingredient_id_fkey FOREIGN KEY (ingredient_id) REFERENCES canonical_ingredients(id) ON DELETE RESTRICT,
  CONSTRAINT recipe_items_pinned_bottle_fk FOREIGN KEY (pinned_bottle_id, ingredient_id) REFERENCES stocked_bottles(id, ingredient_id) ON DELETE RESTRICT,
  CONSTRAINT recipe_items_quantity_unit_chk CHECK (
    (quantity IS NOT NULL AND quantity > 0)
    OR (quantity IS NULL AND LOWER(BTRIM(unit)) IN ('top', 'rinse', 'to taste', 'garnish'))
  )
);
CREATE INDEX recipe_items_cocktail_order_idx ON recipe_items (cocktail_id, display_order, id);
CREATE INDEX recipe_items_ingredient_id_idx ON recipe_items (ingredient_id);
CREATE INDEX recipe_items_pinned_bottle_id_idx ON recipe_items (pinned_bottle_id) WHERE pinned_bottle_id IS NOT NULL;

CREATE TABLE cocktail_photos (
  id uuid PRIMARY KEY,
  cocktail_id uuid NOT NULL REFERENCES cocktails(id) ON DELETE CASCADE,
  is_hero boolean NOT NULL DEFAULT false,
  display_order integer NOT NULL CHECK (display_order >= 0),
  alt_text text CHECK (alt_text IS NULL OR char_length(btrim(alt_text)) BETWEEN 1 AND 200),
  mime_type text NOT NULL DEFAULT 'image/webp' CHECK (mime_type = 'image/webp'),
  thumb_width integer NOT NULL CHECK (thumb_width > 0 AND thumb_width <= 640),
  thumb_height integer NOT NULL CHECK (thumb_height > 0 AND thumb_height <= 640),
  thumb_byte_size integer NOT NULL CHECK (thumb_byte_size > 0),
  detail_width integer NOT NULL CHECK (detail_width > 0 AND detail_width <= 1200),
  detail_height integer NOT NULL CHECK (detail_height > 0 AND detail_height <= 1200),
  detail_byte_size integer NOT NULL CHECK (detail_byte_size > 0),
  display_width integer NOT NULL CHECK (display_width > 0 AND display_width <= 2048),
  display_height integer NOT NULL CHECK (display_height > 0 AND display_height <= 2048),
  display_byte_size integer NOT NULL CHECK (display_byte_size > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cocktail_photos_cocktail_display_order_uniq UNIQUE (cocktail_id, display_order) DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX cocktail_photos_one_hero_per_cocktail_uniq ON cocktail_photos (cocktail_id) WHERE is_hero = true;
CREATE INDEX cocktail_photos_cocktail_order_tiebreak_idx ON cocktail_photos (cocktail_id, display_order, created_at, id);
`;

const REVIEWS_DDL = `
CREATE TABLE reviews (
  id uuid PRIMARY KEY,
  cocktail_id uuid NOT NULL,
  author_user_id uuid NOT NULL,
  rating_half_stars smallint NOT NULL,
  comment text,
  visibility varchar(16) NOT NULL DEFAULT 'visible',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reviews_cocktail_id_fkey FOREIGN KEY (cocktail_id) REFERENCES cocktails(id) ON DELETE CASCADE,
  CONSTRAINT reviews_author_user_id_fkey FOREIGN KEY (author_user_id) REFERENCES user_profiles(id) ON DELETE RESTRICT,
  CONSTRAINT uq_reviews_cocktail_author UNIQUE (cocktail_id, author_user_id),
  CONSTRAINT chk_reviews_rating_half_stars CHECK (rating_half_stars BETWEEN 2 AND 10),
  CONSTRAINT chk_reviews_comment_length CHECK (comment IS NULL OR char_length(comment) BETWEEN 1 AND 1000),
  CONSTRAINT chk_reviews_visibility CHECK (visibility IN ('visible', 'hidden'))
);
CREATE INDEX idx_reviews_cocktail_visible ON reviews (cocktail_id, updated_at DESC, id ASC) WHERE visibility = 'visible';
CREATE INDEX idx_reviews_moderation_queue ON reviews (visibility, updated_at DESC, id ASC);
CREATE INDEX idx_reviews_author ON reviews (author_user_id);

CREATE TABLE review_hides (
  id uuid PRIMARY KEY,
  cocktail_id uuid NOT NULL,
  author_user_id uuid NOT NULL,
  hidden_at timestamptz NOT NULL DEFAULT now(),
  hidden_by_actor_type varchar(16) NOT NULL,
  hidden_by_user_id uuid,
  hidden_by_api_token_id uuid,
  reason text,
  CONSTRAINT review_hides_cocktail_id_fkey FOREIGN KEY (cocktail_id) REFERENCES cocktails(id) ON DELETE CASCADE,
  CONSTRAINT review_hides_author_user_id_fkey FOREIGN KEY (author_user_id) REFERENCES user_profiles(id) ON DELETE RESTRICT,
  CONSTRAINT review_hides_hidden_by_user_id_fkey FOREIGN KEY (hidden_by_user_id) REFERENCES user_profiles(id) ON DELETE SET NULL,
  CONSTRAINT review_hides_hidden_by_api_token_id_fkey FOREIGN KEY (hidden_by_api_token_id) REFERENCES api_tokens(id) ON DELETE SET NULL,
  CONSTRAINT uq_review_hides_cocktail_author UNIQUE (cocktail_id, author_user_id),
  CONSTRAINT chk_review_hides_actor_type CHECK (hidden_by_actor_type IN ('cohost', 'api_token')),
  CONSTRAINT chk_review_hides_moderator_attribution CHECK (
    (hidden_by_actor_type = 'cohost' AND hidden_by_api_token_id IS NULL)
    OR (hidden_by_actor_type = 'api_token' AND hidden_by_user_id IS NULL)
  ),
  CONSTRAINT chk_review_hides_reason_length CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 250)
);
CREATE INDEX idx_review_hides_author ON review_hides (author_user_id);
CREATE INDEX idx_review_hides_hidden_at ON review_hides (hidden_at DESC, id ASC);
`;

const PROMOTION_DDL = `
CREATE TABLE promotion_mode_settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  slide_duration_seconds integer NOT NULL DEFAULT 15 CHECK (slide_duration_seconds BETWEEN 5 AND 60),
  rotate_comments_within_slide boolean NOT NULL DEFAULT true,
  comment_rotation_seconds integer NOT NULL DEFAULT 5 CHECK (comment_rotation_seconds BETWEEN 3 AND 20),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO promotion_mode_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE promotion_cocktail_overrides (
  cocktail_id uuid PRIMARY KEY REFERENCES cocktails(id) ON DELETE CASCADE,
  override_type varchar(16) NOT NULL CHECK (override_type IN ('pinned', 'excluded')),
  pin_order integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((override_type = 'pinned' AND pin_order IS NOT NULL AND pin_order >= 0) OR (override_type = 'excluded' AND pin_order IS NULL))
);
CREATE INDEX idx_promotion_overrides_type_order ON promotion_cocktail_overrides (override_type, pin_order, cocktail_id);
`;

// In dependency order, each keyed by the table whose presence means its migration has landed.
const FIXTURE_GROUPS = [
  ["user_profiles", ACCESS_DDL],
  ["canonical_ingredients", CATALOG_DDL],
  ["reviews", REVIEWS_DDL],
  ["promotion_mode_settings", PROMOTION_DDL],
] as const;
