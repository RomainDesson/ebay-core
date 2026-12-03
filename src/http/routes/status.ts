import { Router } from 'express';
import type { EbayServicePort } from './types';

const currentEnvironment = (): string =>
  process.env.EBAY_SANDBOX === 'true' ? 'sandbox' : 'production';

export function statusRouter(ebayService: EbayServicePort): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  router.get('/status', (_req, res) => {
    res.json({
      status: 'ok',
      environment: currentEnvironment(),
      hasToken: !!ebayService.accessToken,
      tokenExpiration: ebayService.tokenExpiration,
    });
  });

  // Debug endpoint (to be removed, see ticket 04)
  router.get('/debug/config', (_req, res) => {
    res.json({
      environment: currentEnvironment(),
      marketplaceId: ebayService.config.marketplaceId,
      baseUrl: ebayService.baseUrl,
      hasToken: !!ebayService.accessToken,
      tokenExpiration: ebayService.tokenExpiration,
      // Do not expose sensitive keys in production
      appIdPrefix: `${String(ebayService.config.appId).substring(0, 10)}...`,
    });
  });

  return router;
}
