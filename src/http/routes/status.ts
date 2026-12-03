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

  return router;
}
