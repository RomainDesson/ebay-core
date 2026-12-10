import { Router } from 'express';
import { asyncHandler } from '../asyncHandler';
import { HTML_ERRORS, renderHtmlPage } from '../pages/htmlPage';
import { OAUTH_RETURN, oauthReturnLocation } from '../pages/oauthReturn';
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
      const state = stringParam(req.query.state);
      // Return URL from the verified state only; an invalid state keeps the HTML pages.
      const target = accountService.callbackReturn(state);
      if (target !== undefined) res.locals[OAUTH_RETURN] = target;
      const account = await accountService.completeAuthorization({
        code: stringParam(req.query.code),
        state,
        error: stringParam(req.query.error),
      });
      if (target !== undefined) {
        res.redirect(303, oauthReturnLocation(target, { result: 'connected' }));
        return;
      }
      res.type('html').send(
        renderHtmlPage({
          title: 'eBay account connected',
          message: `Account ${account.label} is connected, you can close this tab.`,
        }),
      );
    }),
  );

  return router;
}
