import { createHash } from 'node:crypto';
import dotenv from 'dotenv';
import { z } from 'zod';

const requiredString = z.string().min(1, 'required, must not be empty');

const positiveInteger = (defaultValue: number) =>
  z
    .string()
    .regex(/^[1-9]\d*$/, 'must be a positive integer')
    .default(String(defaultValue))
    .transform(Number);

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const ENCRYPTION_KEY_BYTES = 32;

// One issue per variable: each check runs only if the previous one passed.
const requiredStringFirst = z
  .string()
  .min(1, { error: 'required, must not be empty', abort: true });

const databaseUrl = requiredStringFirst.refine((value) => /^postgres(ql)?:\/\//.test(value), {
  error: 'must be a postgres:// or postgresql:// URL',
  abort: true,
});

// Never echo the value in error messages.
const tokenEncryptionKey = requiredStringFirst
  .refine((value) => BASE64.test(value), { error: 'must be base64 encoded', abort: true })
  .transform((value) => Buffer.from(value, 'base64'))
  .refine((key) => key.length === ENCRYPTION_KEY_BYTES, {
    error: `must decode to ${ENCRYPTION_KEY_BYTES} bytes of base64`,
  });

/** Hops trusted by Express: a number, a boolean, or a list of addresses/subnets (Express syntax). 0 = no proxy. */
const trustProxy = z
  .string()
  .default('0')
  .transform((value): number | boolean | string => {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    if (trimmed === 'true') return true;
    if (trimmed === 'false') return false;
    return trimmed;
  })
  .refine((value) => value !== '', { error: 'must not be empty' })
  .refine((value) => value !== true, {
    error:
      'must not be "true" (any client could spoof X-Forwarded-For); use the number of proxies in front of the app (e.g. 1) or a list of proxy addresses',
  });

/** Comma-separated list of exact origins; empty by default (CORS closed). Never `*`. */
const corsOrigins = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ''),
  )
  .refine((origins) => !origins.includes('*'), {
    error: 'must list exact origins, "*" is not allowed',
  });

/** Scopes a scoped API key can hold; each one but `read` declares its routes in the HTTP layer. */
export const API_KEY_SCOPES = [
  'read',
  'accounts:connect',
  'listings:write',
  'listings:validate',
  'messages:send',
  'messages:read',
] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** A scoped API key: only the SHA-256 (hex) of the key is configured, never the key. */
export type ScopedApiKey = {
  name: string;
  sha256: string;
  scopes: ApiKeyScope[];
  /** Own limit per RATE_LIMIT_WINDOW_MS window; absent → RATE_LIMIT_MAX. */
  rateLimitMax?: number;
};

const SCOPED_KEYS_FORMAT =
  'must be a JSON array of {"name","sha256","scopes"} (name: lowercase letters, digits and "-"; sha256: 64 lowercase hex characters; scopes: a non-empty list of known scopes; rateLimitMax: optional positive integer)';

const scopedKeyEntry = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  scopes: z
    .array(z.enum(API_KEY_SCOPES))
    .min(1)
    .refine((scopes) => new Set(scopes).size === scopes.length),
  rateLimitMax: z.number().int().positive().optional(),
});

/** JSON array of scoped keys; empty or absent means none. Issues never echo the value. */
const scopedApiKeys = z
  .string()
  .default('')
  .transform((value, ctx): ScopedApiKey[] => {
    if (value.trim() === '') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      ctx.addIssue({ code: 'custom', message: SCOPED_KEYS_FORMAT });
      return z.NEVER;
    }
    const result = z.array(scopedKeyEntry).safeParse(parsed);
    if (!result.success) {
      ctx.addIssue({ code: 'custom', message: SCOPED_KEYS_FORMAT });
      return z.NEVER;
    }
    const keys = result.data;
    if (new Set(keys.map((key) => key.name)).size !== keys.length) {
      ctx.addIssue({ code: 'custom', message: 'names must be unique' });
    }
    if (new Set(keys.map((key) => key.sha256)).size !== keys.length) {
      ctx.addIssue({ code: 'custom', message: 'sha256 fingerprints must be unique' });
    }
    return keys;
  });

/** Comma-separated https URLs the OAuth callback may redirect to; kept as written (exact match). */
const oauthReturnUrls = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((url) => url.trim())
      .filter((url) => url !== ''),
  )
  .refine((urls) => urls.every(isAllowedReturnUrl), {
    error: 'must list absolute https URLs without fragment (#), separated by commas',
  });

function isAllowedReturnUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.hash === '' && !value.includes('#');
}

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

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
  RATE_LIMIT_PUBLIC_MAX: positiveInteger(20),
  TRUST_PROXY: trustProxy,
  CORS_ORIGINS: corsOrigins,
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'], {
      error: 'must be one of fatal, error, warn, info, debug, trace, silent',
    })
    .default('info'),
  // Never echo the value in error messages: only its length requirement.
  GATEWAY_API_KEY: z
    .string({ error: 'required, must not be empty' })
    .min(32, 'must be at least 32 characters long (generate one: openssl rand -base64 32)'),
  // Optional; empty means no read-only key. Never echo the value in error messages.
  GATEWAY_READONLY_API_KEY: z
    .string()
    .optional()
    .transform((value) => (value === '' ? undefined : value))
    .refine((value) => value === undefined || value.length >= 32, {
      error: 'must be at least 32 characters long (generate one: openssl rand -base64 32)',
    }),
  GATEWAY_SCOPED_KEYS: scopedApiKeys,
  OAUTH_RETURN_URLS: oauthReturnUrls,
  DATABASE_URL: databaseUrl,
  TOKEN_ENCRYPTION_KEY: tokenEncryptionKey,
  // Never echo the value in error messages: only its length requirement.
  OAUTH_STATE_SECRET: z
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
  /** Optional read-only key (GATEWAY_READONLY_API_KEY): opens GET and HEAD only. */
  readOnlyApiKey?: string;
  /** Scoped keys (GATEWAY_SCOPED_KEYS): each opens the routes of its scopes only. */
  scopedApiKeys: ScopedApiKey[];
  /**
   * Rate limit window and maximums: `max` per API key on authenticated routes, `publicMax`
   * (stricter) per client IP on public routes and rejected (401) requests.
   */
  rateLimit: { windowMs: number; max: number; publicMax: number };
  /** Value of Express `trust proxy` (TRUST_PROXY): number of proxy hops in front of the app. */
  trustProxy: number | boolean | string;
  /** Origins allowed by CORS (CORS_ORIGINS); empty means CORS is closed. */
  corsOrigins: string[];
}

/** Configuration split by section; each adapter only receives its own section. */
export interface AppConfig {
  server: { port: number };
  http: HttpConfig;
  ebay: EbayConfig;
  database: { url: string };
  log: { level: string };
  /** 32-byte AES-256-GCM key encrypting the refresh tokens; never given to the HTTP layer. */
  tokenEncryption: { key: Buffer };
  /** HMAC-SHA256 secret signing the OAuth `state`; never given to the HTTP layer. */
  oauth: {
    stateSecret: string;
    /** URLs the OAuth callback may redirect to (OAUTH_RETURN_URLS), compared exactly. */
    returnUrls: string[];
  };
}

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Debug namespaces used by ebay-api 9.6 (they log request details). */
const EBAY_API_DEBUG_NAMESPACES = [
  'ebay:authNAuth',
  'ebay:error',
  'ebay:oauth2',
  'ebay:request',
  'ebay:xml:request',
];

/** Same matching as the `debug` lib: `*` matches any run of characters, other characters are literal. */
const toDebugRegExp = (pattern: string): RegExp =>
  new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`);

const escapeRegExp = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

/** True when DEBUG (the `debug` lib syntax: comma/space-separated, `-` excludes) enables an ebay-api namespace. */
const enablesEbayLogs = (debug: string | undefined): boolean => {
  const patterns = (debug ?? '').split(/[\s,]+/).filter((pattern) => pattern !== '');
  const included = patterns.filter((pattern) => !pattern.startsWith('-')).map(toDebugRegExp);
  const excluded = patterns
    .filter((pattern) => pattern.startsWith('-'))
    .map((pattern) => toDebugRegExp(pattern.slice(1)));
  return EBAY_API_DEBUG_NAMESPACES.some(
    (name) => included.some((re) => re.test(name)) && !excluded.some((re) => re.test(name)),
  );
};

export type ParseConfigOptions = { warn?: (message: string) => void };

/** Validates the given environment. Never reads process.env. */
export function parseConfig(
  env: Record<string, string | undefined>,
  { warn = () => {} }: ParseConfigOptions = {},
): AppConfig {
  const result = envSchema.safeParse(env);
  const issues = result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);

  // The value of DEBUG is never echoed in these messages.
  if (enablesEbayLogs(env.DEBUG)) {
    if (env.EBAY_SANDBOX === 'false') {
      issues.push('DEBUG: must not enable the ebay-api logs in production, unset it');
    } else {
      warn(
        'DEBUG enables the ebay-api logs: tolerated in sandbox only, never set it in production',
      );
    }
  }

  // Compared on the raw values; the value is never echoed.
  if (env.GATEWAY_READONLY_API_KEY && env.GATEWAY_READONLY_API_KEY === env.GATEWAY_API_KEY) {
    issues.push('GATEWAY_READONLY_API_KEY: must differ from GATEWAY_API_KEY');
  }

  // A scoped key must not be one of the two other keys (fingerprints only, never echoed).
  if (result.success) {
    const fingerprints = new Set(result.data.GATEWAY_SCOPED_KEYS.map((key) => key.sha256));
    if (fingerprints.has(sha256Hex(result.data.GATEWAY_API_KEY))) {
      issues.push('GATEWAY_SCOPED_KEYS: a fingerprint matches GATEWAY_API_KEY');
    }
    const readOnly = result.data.GATEWAY_READONLY_API_KEY;
    if (readOnly !== undefined && fingerprints.has(sha256Hex(readOnly))) {
      issues.push('GATEWAY_SCOPED_KEYS: a fingerprint matches GATEWAY_READONLY_API_KEY');
    }
  }

  if (!result.success || issues.length > 0) throw new ConfigError(issues);

  const vars = result.data;
  return {
    server: { port: vars.PORT },
    http: {
      apiKey: vars.GATEWAY_API_KEY,
      readOnlyApiKey: vars.GATEWAY_READONLY_API_KEY,
      scopedApiKeys: vars.GATEWAY_SCOPED_KEYS,
      rateLimit: {
        windowMs: vars.RATE_LIMIT_WINDOW_MS,
        max: vars.RATE_LIMIT_MAX,
        publicMax: vars.RATE_LIMIT_PUBLIC_MAX,
      },
      trustProxy: vars.TRUST_PROXY,
      corsOrigins: vars.CORS_ORIGINS,
    },
    database: { url: vars.DATABASE_URL },
    log: { level: vars.LOG_LEVEL },
    tokenEncryption: { key: vars.TOKEN_ENCRYPTION_KEY },
    oauth: { stateSecret: vars.OAUTH_STATE_SECRET, returnUrls: vars.OAUTH_RETURN_URLS },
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
export function loadConfig(options: ParseConfigOptions = {}): AppConfig {
  dotenv.config();
  return parseConfig(process.env, options);
}
