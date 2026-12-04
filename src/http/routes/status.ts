import { Router } from 'express';
import { asyncHandler } from '../asyncHandler';
import type { EbayServicePort } from './types';

const environmentOf = (ebayService: EbayServicePort): string =>
  ebayService.config.sandbox ? 'sandbox' : 'production';

export function statusRouter(ebayService: EbayServicePort): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  router.get(
    '/status',
    asyncHandler(async (_req, res) => {
      const { hasToken, tokenExpiration } = await ebayService.getStatus();
      res.json({
        status: 'ok',
        environment: environmentOf(ebayService),
        hasToken,
        tokenExpiration,
      });
    }),
  );

  return router;
}
