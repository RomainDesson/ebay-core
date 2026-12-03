import dotenv from 'dotenv';
import { z } from 'zod';

const requiredString = z.string().min(1, 'obligatoire, ne doit pas être vide');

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
  // Never echo the value in error messages: only its length requirement.
  GATEWAY_API_KEY: z
    .string({ error: 'obligatoire, ne doit pas être vide' })
    .min(32, 'doit contenir au moins 32 caractères (générer : openssl rand -base64 32)'),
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
  gatewayApiKey: string;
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
    gatewayApiKey: vars.GATEWAY_API_KEY,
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
