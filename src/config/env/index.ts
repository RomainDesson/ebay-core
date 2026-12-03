import dotenv from 'dotenv';
import { z } from 'zod';

const requiredString = z.string().min(1, 'obligatoire, ne doit pas être vide');

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const ENCRYPTION_KEY_BYTES = 32;

// One issue per variable: each check runs only if the previous one passed.
const requiredStringFirst = z
  .string()
  .min(1, { error: 'obligatoire, ne doit pas être vide', abort: true });

const databaseUrl = requiredStringFirst.refine((value) => /^postgres(ql)?:\/\//.test(value), {
  error: 'doit être une URL postgres:// ou postgresql://',
  abort: true,
});

const tokenEncryptionKey = requiredStringFirst
  .refine((value) => BASE64.test(value), { error: 'doit être encodée en base64', abort: true })
  .transform((value) => Buffer.from(value, 'base64'))
  .refine((key) => key.length === ENCRYPTION_KEY_BYTES, {
    error: `doit faire ${ENCRYPTION_KEY_BYTES} octets une fois décodée du base64`,
  });

const envSchema = z.object({
  EBAY_APP_ID: requiredString,
  EBAY_CERT_ID: requiredString,
  EBAY_DEV_ID: requiredString,
  EBAY_RUNAME: requiredString,
  EBAY_SANDBOX: z
    .enum(['true', 'false'], { error: 'doit valoir "true" ou "false"' })
    .transform((value) => value === 'true'),
  EBAY_MARKETPLACE_ID: requiredString.default('EBAY_FR'),
  PORT: z
    .string()
    .regex(/^[1-9]\d*$/, 'doit être un entier strictement positif')
    .default('3000')
    .transform(Number),
  STORAGE_PATH: z.string().optional(),
  DATABASE_URL: databaseUrl,
  TOKEN_ENCRYPTION_KEY: tokenEncryptionKey,
});

export interface EbayConfig {
  appId: string;
  certId: string;
  devId: string;
  ruName: string;
  sandbox: boolean;
  marketplaceId: string;
}

export interface AppConfig {
  port: number;
  storagePath: string | undefined;
  databaseUrl: string;
  /** 32-byte AES-256-GCM key encrypting the refresh tokens. */
  tokenEncryptionKey: Buffer;
  ebay: EbayConfig;
}

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Configuration invalide :\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Validates the given environment. Never reads process.env. */
export function parseConfig(env: Record<string, string | undefined>): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.')} : ${issue.message}`),
    );
  }

  const vars = result.data;
  return {
    port: vars.PORT,
    storagePath: vars.STORAGE_PATH,
    databaseUrl: vars.DATABASE_URL,
    tokenEncryptionKey: vars.TOKEN_ENCRYPTION_KEY,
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
