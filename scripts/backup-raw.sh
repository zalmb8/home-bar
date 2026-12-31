#!/usr/bin/env bash
# Layer-2 offline raw backup (STR-005). Archives the 11 restorable tables, taken from one database
# snapshot, plus cocktail photos and avatars. Secret and operational tables are never exported.
# Must run on macOS Bash 3.2 and on the Debian runner image (no python3).
set -euo pipefail
umask 077

usage() {
  echo "Usage: backup-raw.sh [--output-dir <path>] [--skip-media] [--encrypt-recipient <age-public-key>]" >&2
}

die() {
  local status="$1"
  shift
  echo "backup-raw: $*" >&2
  exit "$status"
}

WORK=""
PARTIAL=""
HOLDER_PID=""

# Ends the snapshot transaction. A holder that does not exit on end of input is killed.
stop_holder() {
  [ -n "$HOLDER_PID" ] || return 0
  printf 'COMMIT;\n\\q\n' >&3 2>/dev/null || true
  exec 3>&- || true
  local tries=0
  while kill -0 "$HOLDER_PID" 2>/dev/null && [ "$tries" -lt 50 ]; do
    sleep 0.1
    tries=$((tries + 1))
  done
  kill "$HOLDER_PID" 2>/dev/null || true
  wait "$HOLDER_PID" 2>/dev/null || true
  HOLDER_PID=""
}

cleanup() {
  local status=$?
  # A second signal must not interrupt the removal of the staging directory.
  trap '' HUP INT TERM
  set +e
  stop_holder
  if [ -n "$PARTIAL" ]; then rm -f -- "$PARTIAL" "$PARTIAL.age"; fi
  if [ -n "$WORK" ]; then rm -rf -- "$WORK"; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# A holder that died early must surface as an error message, not as a silent SIGPIPE.
trap '' PIPE
# An unresponsive database endpoint must not hang the backup.
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-10}"

OUTPUT_DIR="./backups"
SKIP_MEDIA=0
RECIPIENT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --output-dir)
      [ $# -ge 2 ] && [ -n "$2" ] || { usage; die 2 "--output-dir needs a path"; }
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --skip-media)
      SKIP_MEDIA=1
      shift
      ;;
    --encrypt-recipient)
      [ $# -ge 2 ] && [ -n "$2" ] || { usage; die 2 "--encrypt-recipient needs an age public key"; }
      RECIPIENT="$2"
      # The value is not echoed: a private key must not end up in logs.
      case "$RECIPIENT" in AGE-SECRET-KEY-*) die 2 "--encrypt-recipient needs a public key" ;; esac
      shift 2
      ;;
    *)
      usage
      die 2 "unknown argument"
      ;;
  esac
done

# --- Keep the database password out of psql and pg_dump argv, which any local user can read ---

# percent_decode <text>: sets DECODED. printf is a builtin, so the value never reaches argv.
percent_decode() {
  local rest="$1" escaped
  while [ "$rest" != "${rest#*%}" ]; do
    rest="${rest#*%}"
    case "$rest" in
      00* | 0[aAdD]*) die 2 "DATABASE_URL has an unsupported percent-encoded character" ;;
      [0-9a-fA-F][0-9a-fA-F]*) ;;
      *) die 2 "DATABASE_URL has an invalid percent-encoding" ;;
    esac
  done
  escaped="${1//\\/\\\\}"
  escaped="${escaped//\%/\\x}"
  # Bash 3.2 does not assign when the result is empty.
  DECODED=""
  [ -z "$escaped" ] || printf -v DECODED '%b' "$escaped"
}

# Splits DATABASE_URL the way libpq does, into DB_URL (no password) and DB_PASSWORD. Every other
# part of the URI, query parameters included, is passed on unchanged.
split_database_url() {
  local url="$DATABASE_URL" scheme rest head userinfo="" query="" kept="" param hosts host
  case "$url" in
    postgresql://* | postgres://*) ;;
    *) die 2 "DATABASE_URL must be a postgresql:// URI" ;;
  esac
  scheme="${url%%://*}://"
  rest="${url#*://}"
  DB_PASSWORD=""

  # libpq ends the user part at the first "@" that comes before any "/".
  head="${rest%%[@/]*}"
  case "${rest#"$head"}" in
    @*)
      rest="${rest#"$head"@}"
      userinfo="${head%%:*}@"
      case "$userinfo" in *\?*) die 2 "DATABASE_URL has an unencoded '?' in its user name" ;; esac
      if [ "$head" != "${head%%:*}" ]; then
        percent_decode "${head#*:}"
        DB_PASSWORD="$DECODED"
      fi
      ;;
  esac
  # An unencoded "@" or "/" in a password would leave part of it in the host or database name.
  head="${rest%%\?*}"
  case "$head" in *@*) die 2 "percent-encode any '@' or '/' in the DATABASE_URL password" ;; esac
  if [ "$head" != "$rest" ]; then query="${rest#*\?}"; fi
  # A non-numeric port is most likely a password that was not recognized as one.
  hosts="${head%%/*}"
  while [ -n "$hosts" ]; do
    host="${hosts%%,*}"
    if [ "$host" = "$hosts" ]; then hosts=""; else hosts="${hosts#*,}"; fi
    case "$host" in \[*) host="${host#*]}" ;; esac
    case "$host" in
      *:*) case "${host#*:}" in *[!0-9]*) die 2 "DATABASE_URL has a non-numeric port" ;; esac ;;
    esac
  done

  while [ -n "$query" ]; do
    param="${query%%&*}"
    if [ "$param" = "$query" ]; then query=""; else query="${query#*&}"; fi
    case "$param" in *=*) ;; *) die 2 "DATABASE_URL has a query parameter without '='" ;; esac
    percent_decode "${param%%=*}"
    case "$DECODED" in
      password)
        percent_decode "${param#*=}"
        DB_PASSWORD="$DECODED"
        ;;
      sslpassword) die 2 "sslpassword in DATABASE_URL is not supported" ;;
      # Dropped only when the URL has its own password, which would override the file anyway.
      passfile) PASSFILE_PARAM="$param" ;;
      *) kept="$kept${kept:+&}$param" ;;
    esac
  done
  if [ -z "$DB_PASSWORD" ] && [ -n "$PASSFILE_PARAM" ]; then kept="$kept${kept:+&}$PASSFILE_PARAM"; fi
  DB_URL="$scheme$userinfo$head${kept:+?$kept}"
}

# --- Preflight: nothing is read from the database or written to disk until this passes ---

require_tool() {
  command -v "$1" >/dev/null 2>&1 || die 2 "missing required tool: $1"
}

require_env() {
  local name
  for name in "$@"; do
    [ -n "${!name:-}" ] || die 2 "$name is not set"
  done
}

for tool in pg_dump psql tar gzip awk; do require_tool "$tool"; done
if command -v sha256sum >/dev/null 2>&1; then
  SHA256=(sha256sum)
elif command -v shasum >/dev/null 2>&1; then
  SHA256=(shasum -a 256)
else
  die 2 "missing required tool: sha256sum or shasum"
fi
if [ -n "$RECIPIENT" ]; then require_tool age; fi
require_env DATABASE_URL
DB_URL=""
DB_PASSWORD=""
DECODED=""
PASSFILE_PARAM=""
split_database_url

MEDIA_MODE="${MEDIA_STORE_MODE:-r2}"
S3_CLIENT=""
if [ "$SKIP_MEDIA" -eq 0 ]; then
  case "$MEDIA_MODE" in
    r2)
      if command -v aws >/dev/null 2>&1; then
        S3_CLIENT="aws"
      elif command -v rclone >/dev/null 2>&1; then
        S3_CLIENT="rclone"
      else
        die 2 "missing required tool: aws or rclone"
      fi
      require_env S3_ENDPOINT S3_BUCKET S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY
      ;;
    local)
      require_env LOCAL_MEDIA_DIR
      # A mistyped path must not produce a backup without photos. An empty directory is fine.
      [ -d "$LOCAL_MEDIA_DIR" ] || die 2 "LOCAL_MEDIA_DIR does not exist or is not a directory"
      ;;
    *) die 2 "MEDIA_STORE_MODE must be r2 or local" ;;
  esac
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/homebar-backup.XXXXXX")"
ERRLOG="$WORK/stderr.log"

# The password reaches libpq through a private password file, removed with the staging directory.
if [ -n "$DB_PASSWORD" ]; then
  escaped="${DB_PASSWORD//\\/\\\\}"
  escaped="${escaped//:/\\:}"
  printf '*:*:*:*:%s\n' "$escaped" >"$WORK/pgpass"
  export PGPASSFILE="$WORK/pgpass"
  # PGPASSWORD would take precedence over the file.
  unset PGPASSWORD escaped
fi
DB_PASSWORD=""
DECODED=""

# Client tools can echo parts of a malformed connection string, so their stderr is never passed
# through. Only PostgreSQL server ERROR lines are shown.
fail_db() {
  grep 'ERROR:  ' "$ERRLOG" >&2 || true
  die 1 "$1"
}

SERVER_VERSION_NUM="$(psql "$DB_URL" -XAtq -v ON_ERROR_STOP=1 -c 'SHOW server_version_num' 2>"$ERRLOG")" ||
  fail_db "could not connect to the database (check DATABASE_URL)"
case "$SERVER_VERSION_NUM" in '' | *[!0-9]*) die 1 "unexpected server version" ;; esac
SERVER_MAJOR=$((SERVER_VERSION_NUM / 10000))
DUMP_MAJOR="$(pg_dump --version | awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]/) { print $i + 0; exit } }')"
DUMP_MAJOR="${DUMP_MAJOR%%.*}"
# PostgreSQL 18 is pinned: a newer pg_dump can write settings that fail a restore into 18.
if [ "$DUMP_MAJOR" != "18" ] || [ "$SERVER_MAJOR" != "18" ]; then
  die 2 "pg_dump and the server must both be major version 18 (pg_dump ${DUMP_MAJOR:-unknown}, server $SERVER_MAJOR)"
fi

mkdir -p -- "$OUTPUT_DIR"
STAGING="$WORK/archive"
mkdir -p "$STAGING/sql" "$STAGING/media"

# --- One exported snapshot, held open by a background psql fed through a FIFO ---

mkfifo "$WORK/holder.in"
psql "$DB_URL" -XAtq -v ON_ERROR_STOP=1 <"$WORK/holder.in" >"$WORK/holder.out" 2>"$ERRLOG" &
HOLDER_PID=$!
exec 3>"$WORK/holder.in"
printf '%s\n' \
  'SET idle_in_transaction_session_timeout = 0;' \
  'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' \
  'SELECT pg_export_snapshot();' >&3 || true

SNAPSHOT_ID=""
tries=0
while [ -z "$SNAPSHOT_ID" ]; do
  # read fails until the whole line, newline included, has been written.
  if IFS= read -r line <"$WORK/holder.out"; then
    SNAPSHOT_ID="$line"
    break
  fi
  kill -0 "$HOLDER_PID" 2>/dev/null || fail_db "the snapshot session ended early"
  [ "$tries" -lt 300 ] || fail_db "timed out waiting for the database snapshot"
  sleep 0.1
  tries=$((tries + 1))
done
case "$SNAPSHOT_ID" in
  *[!0-9A-F-]*) die 1 "unexpected snapshot identifier" ;;
esac

# snapshot_query <statement>: runs it in the exported snapshot and writes the result to stdout.
snapshot_query() {
  PGCLIENTENCODING=UTF8 psql "$DB_URL" -XAtq -v ON_ERROR_STOP=1 2>"$ERRLOG" 3>&- <<SQL
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET TRANSACTION SNAPSHOT '$SNAPSHOT_ID';
SET LOCAL statement_timeout = 0;
SET LOCAL lock_timeout = '60s';
SET LOCAL DateStyle = ISO;
$1
COMMIT;
SQL
}

# export_copy <file> <table> <columns> <select list>
export_copy() {
  local file="$STAGING/sql/$1" table="$2" columns="$3" select_list="$4"
  printf 'COPY public.%s (%s) FROM stdin;\n' "$table" "$columns" >"$file"
  snapshot_query "COPY (SELECT $select_list FROM public.$table ORDER BY id ASC) TO STDOUT WITH (FORMAT text);" \
    >>"$file" || fail_db "export of $table failed"
  printf '\\.\n' >>"$file"
}

PROFILE_COLUMNS="id, google_sub, display_name, avatar_hash16, created_at, updated_at"
export_copy 01-user-profiles.sql user_profiles "$PROFILE_COLUMNS" "$PROFILE_COLUMNS"

# --strict-names: without it pg_dump silently skips a missing table when any other one matches.
pg_dump "$DB_URL" \
  --snapshot="$SNAPSHOT_ID" \
  --data-only --no-owner --no-privileges --format=plain --encoding=UTF8 --strict-names \
  --lock-wait-timeout=60000 \
  --table=public.canonical_ingredients \
  --table=public.stocked_bottles \
  --table=public.cocktails \
  --table=public.recipe_items \
  --table=public.cocktail_photos \
  --table=public.reviews \
  --table=public.promotion_mode_settings \
  --table=public.promotion_cocktail_overrides \
  --table=public.catalog_feature_settings \
  >"$STAGING/sql/02-domain-tables.sql" 2>"$ERRLOG" 3>&- || fail_db "pg_dump failed"

# hidden_by_api_token_id points at the excluded api_tokens table, so it is exported as NULL.
export_copy 03-review-hides.sql review_hides \
  "id, cocktail_id, author_user_id, hidden_at, hidden_by_actor_type, hidden_by_user_id, hidden_by_api_token_id, reason" \
  "id, cocktail_id, author_user_id, hidden_at, hidden_by_actor_type, hidden_by_user_id, NULL::uuid AS hidden_by_api_token_id, reason"

# The object keys the snapshot refers to, checked against the staged media below.
MEDIA_KEYS="$WORK/media-keys"
if [ "$SKIP_MEDIA" -eq 0 ]; then
  snapshot_query "SELECT 'cocktails/' || cocktail_id || '/' || id || '/' || variant || '.webp'
    FROM public.cocktail_photos CROSS JOIN (VALUES ('thumb'), ('detail'), ('display')) AS variants (variant)
    UNION ALL SELECT 'avatars/' || id || '/' || avatar_hash16 || '.webp'
    FROM public.user_profiles WHERE avatar_hash16 IS NOT NULL;" >"$MEDIA_KEYS" || fail_db "listing referenced media failed"
fi

stop_holder

cat >"$STAGING/sql/restore.sql" <<'SQL'
-- Home Bar raw backup restore. Needs no superuser.
--   1. Migrate an empty database:  DATABASE_URL="$NEW_DATABASE_URL" npm run db:migrate
--   2. From the archive root:      psql "$NEW_DATABASE_URL" --set ON_ERROR_STOP=1 -f sql/restore.sql
--   3. Put media/ back into the media store (R2 bucket or LOCAL_MEDIA_DIR).
--   4. Start the app: it bootstraps the guest access policy (new time-based access epoch, new House Code).
--      Then configure env vars, re-pair displays, and mint new API tokens.
\set ON_ERROR_STOP on
BEGIN;
SET client_encoding = 'UTF8';
DELETE FROM public.promotion_mode_settings;
DELETE FROM public.catalog_feature_settings;
\ir 01-user-profiles.sql
\ir 02-domain-tables.sql
\ir 03-review-hides.sql
COMMIT;
SQL

# --- Media ---

if [ "$SKIP_MEDIA" -eq 0 ]; then
  if [ "$MEDIA_MODE" = "local" ]; then
    for prefix in cocktails avatars; do
      if [ -d "$LOCAL_MEDIA_DIR/$prefix" ]; then
        mkdir -p "$STAGING/media/$prefix"
        cp -RL "$LOCAL_MEDIA_DIR/$prefix/." "$STAGING/media/$prefix/" || die 1 "copying $prefix failed"
      fi
    done
  else
    for prefix in cocktails avatars; do
      mkdir -p "$STAGING/media/$prefix"
      if [ "$S3_CLIENT" = "aws" ]; then
        AWS_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" \
          AWS_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" \
          AWS_SESSION_TOKEN="" \
          AWS_DEFAULT_REGION="${S3_REGION:-auto}" \
          aws s3 sync --only-show-errors --endpoint-url "$S3_ENDPOINT" \
          "s3://$S3_BUCKET/$prefix/" "$STAGING/media/$prefix/" || die 1 "media sync of $prefix failed"
      else
        # Credentials go through the environment so they never appear in the process list.
        RCLONE_CONFIG_HOMEBAR_TYPE=s3 \
          RCLONE_CONFIG_HOMEBAR_PROVIDER=Other \
          RCLONE_CONFIG_HOMEBAR_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID" \
          RCLONE_CONFIG_HOMEBAR_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY" \
          RCLONE_CONFIG_HOMEBAR_ENDPOINT="$S3_ENDPOINT" \
          RCLONE_CONFIG_HOMEBAR_REGION="${S3_REGION:-auto}" \
          rclone copy "homebar:$S3_BUCKET/$prefix" "$STAGING/media/$prefix" || die 1 "media sync of $prefix failed"
      fi
    done
  fi
fi

# A file can be missing from the store, or deleted after the snapshot was taken. Keys are counted,
# not printed: they contain user ids.
if [ "$SKIP_MEDIA" -eq 0 ]; then
  MISSING=0
  while IFS= read -r key; do
    file="$STAGING/media/$key"
    # A symlink would be archived as a link, without the photo.
    if [ ! -f "$file" ] || [ -L "$file" ]; then MISSING=$((MISSING + 1)); fi
  done <"$MEDIA_KEYS"
  [ "$MISSING" -eq 0 ] || die 1 "$MISSING media file(s) referenced by the database are missing; no backup written"
fi

# --- Structural self-check: reads COPY headers and row fields, never searches user text ---

awk '
  BEGIN {
    FS = "\t"
    n = split("user_profiles canonical_ingredients stocked_bottles cocktails recipe_items cocktail_photos reviews review_hides promotion_mode_settings promotion_cocktail_overrides catalog_feature_settings", names, " ")
    for (i = 1; i <= n; i++) allowed[names[i]] = 1
  }
  function fail(reason) {
    print "backup-raw: security self-check failed: " reason > "/dev/stderr"
    failed = 1
    exit 1
  }
  FNR == 1 && in_data { fail("unterminated COPY block") }
  in_data {
    if ($0 == "\\.") in_data = 0
    else if (table == "review_hides" && $7 != "\\N") fail("review_hides row carries an API token id")
    next
  }
  /^COPY / {
    if ($0 !~ /^COPY public\.[a-z0-9_]+ \([^()]*\) FROM stdin;$/) fail("unrecognized COPY statement")
    table = $0
    sub(/^COPY public\./, "", table)
    sub(/ .*/, "", table)
    if (!(table in allowed)) fail("table " table " is not restorable")
    columns = $0
    sub(/^[^(]*\(/, "", columns)
    sub(/\).*/, "", columns)
    count = split(columns, column, ", ")
    if (table == "user_profiles")
      for (i = 1; i <= count; i++)
        if (column[i] ~ /verified_email/) fail("user_profiles includes verified_email")
    if (table == "review_hides" && column[7] != "hidden_by_api_token_id") fail("unexpected review_hides columns")
    in_data = 1
  }
  END {
    if (!failed && in_data) {
      print "backup-raw: security self-check failed: unterminated COPY block" > "/dev/stderr"
      exit 1
    }
  }
' "$STAGING"/sql/*.sql || exit 1

# --- Checksums and archive ---

(
  cd "$STAGING"
  find sql media -type f | LC_ALL=C sort | while IFS= read -r file; do
    "${SHA256[@]}" "$file"
  done >CHECKSUMS.sha256
)
MEDIA_COUNT="$(find "$STAGING/media" -type f | awk 'END { print NR }')"
SQL_COUNT="$(find "$STAGING/sql" -type f | awk 'END { print NR }')"

ARCHIVE="$OUTPUT_DIR/home-bar-raw-backup-$(date -u +%Y-%m-%dT%H-%M-%SZ).tar.gz"
if [ -n "$RECIPIENT" ]; then FINAL="$ARCHIVE.age"; else FINAL="$ARCHIVE"; fi
[ ! -e "$FINAL" ] || die 1 "refusing to overwrite $FINAL"

# Built under a temporary name, so a failure never leaves a half-written archive behind.
PARTIAL="$(mktemp "$OUTPUT_DIR/.home-bar-raw-backup.XXXXXX")"
# tar must not add macOS metadata files. With a recipient, the archive is streamed straight into
# age, so no plaintext archive is ever written to the output directory.
export COPYFILE_DISABLE=1
if [ -n "$RECIPIENT" ]; then
  tar --no-xattrs -czf - -C "$STAGING" sql media CHECKSUMS.sha256 |
    age -r "$RECIPIENT" -o "$PARTIAL.age" || die 1 "creating the encrypted archive failed"
  chmod 600 "$PARTIAL.age"
  mv -- "$PARTIAL.age" "$FINAL"
  rm -f -- "$PARTIAL"
else
  tar --no-xattrs -czf "$PARTIAL" -C "$STAGING" sql media CHECKSUMS.sha256 || die 1 "creating the archive failed"
  chmod 600 "$PARTIAL"
  mv -- "$PARTIAL" "$FINAL"
fi
PARTIAL=""

echo "Backup written: $FINAL"
echo "Files: $SQL_COUNT SQL, $MEDIA_COUNT media"
echo "This backup is private: it holds household names, reviews and photos. Store it as carefully as live data."
