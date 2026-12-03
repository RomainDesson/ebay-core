import { Router } from 'express';
import type { EbayServicePort } from './types';

const environmentOf = (ebayService: EbayServicePort): string =>
  ebayService.config.sandbox ? 'sandbox' : 'production';

export function statusRouter(ebayService: EbayServicePort): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  router.get('/status', (_req, res) => {
    res.json({
      status: 'ok',
      environment: environmentOf(ebayService),
      hasToken: !!ebayService.accessToken,
      tokenExpiration: ebayService.tokenExpiration,
    });
  });

  // Debug endpoint (to be removed, see ticket 04)
  router.get('/debug/config', (_req, res) => {
    res.json({
      environment: environmentOf(ebayService),
      marketplaceId: ebayService.config.marketplaceId,
      baseUrl: ebayService.baseUrl,
      hasToken: !!ebayService.accessToken,
      tokenExpiration: ebayService.tokenExpiration,
      // Do not expose sensitive keys in production
      appIdPrefix: `${ebayService.config.appId.substring(0, 10)}...`,
    });
  });

  return router;
}
