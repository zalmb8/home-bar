import { z } from "zod";

export class EnvValidationError extends Error {
  constructor(problems: string[]) {
    super(`Invalid environment:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "EnvValidationError";
  }
}

// Every message below is a fixed string: a rejected value is never echoed back.
const requiredString = z.string({ error: "is required" }).min(1, "must not be empty");

const intInRange = (min: number, max: number) => {
  const error = `must be an integer between ${min} and ${max}`;
  return z.coerce.number({ error }).int(error).min(min, error).max(max, error);
};

const booleanFlag = z
  .enum(["true", "false"], { error: 'must be "true" or "false"' })
  .default("false")
  .transform((value) => value === "true");

const generation = z
  .string()
  .trim()
  .min(1, "must not be blank")
  .max(64, "must be at most 64 characters")
  .default("1");

function protocolOf(value: string): string | undefined {
  try {
    return new URL(value).protocol;
  } catch {
    return undefined;
  }
}

/** Returns undefined unless the string is a well-formed hex or base64/base64url encoding. */
function decodeSecret(value: string): Buffer | undefined {
  // All-hex input is always read as hex, so a short hex key cannot pass as base64.
  if (/^[0-9a-fA-F]+$/.test(value)) {
    return value.length >= 64 && value.length % 2 === 0 ? Buffer.from(value, "hex") : undefined;
  }
  const unpadded = value.replace(/={1,2}$/, "");
  if (unpadded.length % 4 === 1) return undefined;
  if (/^[A-Za-z0-9+/]+$/.test(unpadded)) return Buffer.from(unpadded, "base64");
  if (/^[A-Za-z0-9_-]+$/.test(unpadded)) return Buffer.from(unpadded, "base64url");
  return undefined;
}

const emailSchema = z.email();

const fieldsSchema = z.object({
  APP_ENV: z
    .enum(["development", "test", "production"], {
      error: 'must be "development", "test", or "production"',
    })
    .default("development"),
  PORT: intInRange(1, 65535).default(3000),
  DATABASE_URL: requiredString.regex(
    /^postgres(ql)?:\/\//i,
    "must be a postgres:// or postgresql:// URL",
  ),
  DB_STATEMENT_TIMEOUT_MS: intInRange(500, 3000).default(3000),
  APP_ORIGIN: requiredString
    .trim()
    .refine((value) => ["http:", "https:"].includes(protocolOf(value) ?? ""), "must be an http(s) URL")
    .transform((value) => new URL(value).origin),
  APP_SIGNING_SECRET: requiredString.refine(
    (value) => (decodeSecret(value)?.length ?? 0) >= 32,
    "must encode at least 32 bytes (64+ hex characters, or base64/base64url)",
  ),
  COHOST_ALLOWLIST: z
    .string()
    .default("")
    .transform((value, ctx): ReadonlySet<string> => {
      const entries = value
        .split(",")
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
      if (!entries.every((entry) => emailSchema.safeParse(entry).success)) {
        ctx.addIssue({ code: "custom", message: "contains an entry that is not a valid email address" });
      }
      return new Set(entries);
    }),
  GOOGLE_CLIENT_ID: requiredString,
  GOOGLE_CLIENT_SECRET: requiredString,
  COHOST_SESSION_GENERATION: generation,
  API_TOKEN_GENERATION: generation,
  TRUSTED_PROXY_IP_HEADER: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[!#$%&'*+.^_`|~0-9a-z-]*$/, "must be an HTTP header name")
    .transform((value) => value || undefined)
    .optional(),
  ALLOW_LOCAL_MEDIA_IN_PROD: booleanFlag,
  MEDIA_STORE_MODE: z.enum(["r2", "local"], { error: 'must be "r2" or "local"' }).optional(),
  S3_ENDPOINT: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_REGION: z.string().default("auto"),
  LOCAL_MEDIA_DIR: z.string().optional(),
  SKIP_STARTUP_CHECKS: booleanFlag,
});

// Cross-field rules run against the raw input in their own schema: Zod skips an object's
// superRefine when any field fails, which would hide these problems until the next boot.
const crossFieldSchema = z
  .record(z.string(), z.string().optional())
  .superRefine((raw, ctx) => {
    const issue = (name: string, message: string) =>
      ctx.addIssue({ code: "custom", path: [name], message });
    const isProduction = raw.APP_ENV === "production";

    if (isProduction && raw.APP_ORIGIN && protocolOf(raw.APP_ORIGIN) === "http:") {
      issue("APP_ORIGIN", "must use https when APP_ENV is production");
    }
    if (raw.NODE_ENV === "production" && !raw.TRUSTED_PROXY_IP_HEADER?.trim()) {
      issue("TRUSTED_PROXY_IP_HEADER", "is required when NODE_ENV is production");
    }
    if (isProduction && raw.SKIP_STARTUP_CHECKS === "true") {
      issue("SKIP_STARTUP_CHECKS", "cannot be true when APP_ENV is production");
    }

    const mode = raw.MEDIA_STORE_MODE ?? (isProduction ? "r2" : "local");
    if (mode === "r2") {
      for (const name of ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]) {
        if (!raw[name]) issue(name, "is required when MEDIA_STORE_MODE is r2");
      }
      if (isProduction && raw.S3_ENDPOINT && protocolOf(raw.S3_ENDPOINT) !== "https:") {
        issue("S3_ENDPOINT", "must be an https:// URL when APP_ENV is production");
      }
      if (raw.S3_REGION === "") issue("S3_REGION", "must not be empty");
    } else if (mode === "local") {
      if (raw.LOCAL_MEDIA_DIR === "" || (isProduction && !raw.LOCAL_MEDIA_DIR)) {
        issue("LOCAL_MEDIA_DIR", "is required when MEDIA_STORE_MODE is local");
      }
      if (isProduction && raw.ALLOW_LOCAL_MEDIA_IN_PROD !== "true") {
        issue("MEDIA_STORE_MODE", "local storage in production requires ALLOW_LOCAL_MEDIA_IN_PROD=true");
      }
    }
  });

export type Env = Omit<z.output<typeof fieldsSchema>, "MEDIA_STORE_MODE"> & {
  MEDIA_STORE_MODE: "r2" | "local";
  APP_SIGNING_SECRET_BYTES: Buffer;
};

export function parseEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const fields = fieldsSchema.safeParse(raw);
  const crossField = crossFieldSchema.safeParse({ ...raw });

  if (!fields.success || !crossField.success) {
    const issues = [...(fields.error?.issues ?? []), ...(crossField.error?.issues ?? [])];
    // One line per variable: the first reason reported for it.
    const reasons = new Map<string, string>();
    for (const { path, message } of issues) {
      const name = path.join(".");
      if (!reasons.has(name)) reasons.set(name, message);
    }
    throw new EnvValidationError([...reasons].map(([name, message]) => `${name}: ${message}`));
  }

  const env = fields.data;
  const mode = env.MEDIA_STORE_MODE ?? (env.APP_ENV === "production" ? "r2" : "local");
  return {
    ...env,
    MEDIA_STORE_MODE: mode,
    LOCAL_MEDIA_DIR: env.LOCAL_MEDIA_DIR ?? (env.APP_ENV === "production" ? undefined : ".local-media"),
    APP_SIGNING_SECRET_BYTES: decodeSecret(env.APP_SIGNING_SECRET)!,
  };
}

let cached: Env | undefined;

export function getEnv(): Env {
  cached ??= parseEnv();
  return cached;
}

export function resetEnvForTest(): void {
  cached = undefined;
}
