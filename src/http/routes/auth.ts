import { Router } from 'express';
import { asyncHandler } from '../asyncHandler';
import { HTML_ERRORS, renderHtmlPage } from '../pages/htmlPage';
import type { AccountServicePort } from './types';

const stringParam = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

export function authRouter(accountService: AccountServicePort): Router {
  const router = Router();

  // eBay redirects the seller's browser here: success and errors are rendered as HTML pages.
  router.get(
    '/auth/ebay/callback',
    asyncHandler(async (req, res) => {
      res.locals[HTML_ERRORS] = true;
      const account = await accountService.completeAuthorization({
        code: stringParam(req.query.code),
        state: stringParam(req.query.state),
        error: stringParam(req.query.error),
      });
      res.type('html').send(
        renderHtmlPage({
          title: 'eBay account connected',
          message: `Account ${account.label} is connected, you can close this tab.`,
        }),
      );
    }),
  );

  // Legacy single-account flow: authorization URL of the default account.
  router.get(
    '/auth/ebay/url',
    asyncHandler(async (_req, res) => {
      res.json({ authUrl: await accountService.defaultAccountAuthorizationUrl() });
    }),
  );

  return router;
}
