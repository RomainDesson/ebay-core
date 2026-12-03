import dotenv from 'dotenv';
import { z } from 'zod';

const requiredString = z.string().min(1, 'required, must not be empty');

const positiveInteger = (defaultValue: number) =>
  z
    .string()
    .regex(/^[1-9]\d*$/, 'must be a positive integer')
    .default(String(defaultValue))
    .transform(Number);

const envSchema = z.object({
  EBAY_APP_ID: requiredString,
  EBAY_CERT_ID: requiredString,
  EBAY_DEV_ID: requiredString,
  EBAY_RUNAME: requiredString,
  EBAY_SANDBOX: z
    .enum(['true', 'false'], { error: 'must be "true" or "false"' })
    .transform((value) => value === 'true'),
  EBAY_MARKETPLACE_ID: requiredString.default('EBAY_FR'),
  PORT: positiveInteger(3000),
  RATE_LIMIT_WINDOW_MS: positiveInteger(15 * 60 * 1000),
  RATE_LIMIT_MAX: positiveInteger(100),
  STORAGE_PATH: z.string().optional(),
  // Never echo the value in error messages: only its length requirement.
  GATEWAY_API_KEY: z
    .string({ error: 'required, must not be empty' })
    .min(32, 'must be at least 32 characters long (generate one: openssl rand -base64 32)'),
});

export interface EbayConfig {
  appId: string;
  certId: string;
  devId: string;
  ruName: string;
  sandbox: boolean;
  marketplaceId: string;
}

export interface HttpConfig {
  /** Gateway API key expected in `Authorization: Bearer <key>` (GATEWAY_API_KEY). */
  apiKey: string;
  /** Requests allowed per client IP and window. */
  rateLimit: { windowMs: number; max: number };
}

/** Configuration split by section; each adapter only receives its own section. */
export interface AppConfig {
  server: { port: number };
  http: HttpConfig;
  ebay: EbayConfig;
  storage: { path: string | undefined };
}

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Validates the given environment. Never reads process.env. */
export function parseConfig(env: Record<string, string | undefined>): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }

  const vars = result.data;
  return {
    server: { port: vars.PORT },
    http: {
      apiKey: vars.GATEWAY_API_KEY,
      rateLimit: { windowMs: vars.RATE_LIMIT_WINDOW_MS, max: vars.RATE_LIMIT_MAX },
    },
    storage: { path: vars.STORAGE_PATH },
    ebay: {
      appId: vars.EBAY_APP_ID,
      certId: vars.EBAY_CERT_ID,
      devId: vars.EBAY_DEV_ID,
      ruName: vars.EBAY_RUNAME,
      sandbox: vars.EBAY_SANDBOX,
      marketplaceId: vars.EBAY_MARKETPLACE_ID,
    },
  };
}

/** Loads .env (if any) then validates process.env. The only place reading process.env. */
export function loadConfig(): AppConfig {
  dotenv.config();
  return parseConfig(process.env);
}
