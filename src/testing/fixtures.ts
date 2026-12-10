import type { AppConfig, EbayConfig } from '../config/env';

/** eBay application config shared by the tests (sandbox, French marketplace). */
export const EBAY_CONFIG: EbayConfig = {
  appId: 'TestApp-1234567890',
  certId: 'cert',
  devId: 'dev',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ruName: 'Test-RuName',
};

/** HTTP config shared by the tests: given API key, generous rate limits, no proxy, CORS closed. */
export const httpConfig = (apiKey: string): AppConfig['http'] => ({
  apiKey,
  rateLimit: { windowMs: 60_000, max: 1000, publicMax: 1000 },
  trustProxy: 0,
  corsOrigins: [],
  scopedApiKeys: [],
});
