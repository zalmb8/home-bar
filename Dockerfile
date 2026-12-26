# syntax=docker/dockerfile:1

# Prebuilt sharp binaries cannot decode HEVC/HEIC, so sharp is compiled against
# Debian's libvips + libheif (ADR-001, ADR-003).
FROM node:22-trixie-slim AS build-base
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    libvips-dev libheif-dev libde265-dev libde265-0 pkg-config python3 make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV SHARP_FORCE_GLOBAL_LIBVIPS=1 NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

FROM build-base AS deps
COPY package.json package-lock.json ./
RUN npm ci \
  && test -n "$(find node_modules/sharp/src/build/Release -name 'sharp-*.node')"

FROM build-base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build
# Drop the traced prebuilt libvips packages: they lack HEIC and must never be a fallback.
RUN rm -rf .next/standalone/node_modules/@img
# Gather sharp and its production dependency tree, including the compiled binding.
RUN node -e ' \
  const fs = require("node:fs"), path = require("node:path"); \
  const seen = new Set(); \
  const find = (name, from) => { \
    for (let dir = from; ; dir = path.dirname(dir)) { \
      const candidate = path.join(dir, "node_modules", name); \
      if (fs.existsSync(path.join(candidate, "package.json"))) return candidate; \
      if (dir === path.dirname(dir)) throw new Error("missing dependency " + name); \
    } \
  }; \
  const visit = (dir) => { \
    if (seen.has(dir)) return; \
    seen.add(dir); \
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); \
    for (const name of Object.keys(pkg.dependencies ?? {})) visit(find(name, dir)); \
  }; \
  visit(find("sharp", "/app")); \
  for (const dir of seen) fs.cpSync(dir, path.join("/sharp-tree", path.relative("/app", dir)), { recursive: true }); \
'

FROM node:22-trixie-slim AS runner
# pg_dump must be major 18 (from PGDG) to match the PostgreSQL 18 server: an older pg_dump refuses it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    libvips42t64 libheif1 libheif-plugin-libde265 libde265-0 postgresql-client-18 \
  && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 1001 nextjs \
  && useradd --system --uid 1001 --gid nextjs --no-create-home nextjs \
  && printf '#!/bin/sh\nexec node /app/dist/scripts/homebar-cli.js "$@"\n' > /usr/local/bin/homebar \
  && chmod 0755 /usr/local/bin/homebar

WORKDIR /app
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/dist/scripts/homebar-cli.js /app/dist/scripts/migrate.js ./dist/scripts/
COPY --from=builder /app/scripts/backup-raw.sh ./scripts/backup-raw.sh
COPY --from=builder /sharp-tree/node_modules ./node_modules
RUN chmod +x /app/scripts/backup-raw.sh

ENV NODE_ENV=production APP_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NODE_OPTIONS="--max-old-space-size=384"
USER nextjs
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "server.js"]
