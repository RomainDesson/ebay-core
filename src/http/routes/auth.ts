import { Router } from 'express';
import { AppError } from '../../errors';
import { asyncHandler } from '../asyncHandler';
import type { EbayServicePort } from './types';

export function authRouter(ebayService: EbayServicePort): Router {
  const router = Router();

  // OAuth callback
  router.get(
    '/auth/ebay/callback',
    asyncHandler(async (req, res) => {
      const { code } = req.query;
      if (!code) {
        throw new AppError('VALIDATION_ERROR', 400, 'Missing authorization code');
      }

      await ebayService.getInitialTokens(String(code));
      res.json({ message: 'Authentification réussie' });
    }),
  );

  // Builds the eBay authorization URL
  router.get('/auth/ebay/url', (_req, res) => {
    const { config } = ebayService;

    // The base URL must be signin.ebay.com
    const baseSignInUrl = `https://${config.sandbox ? 'signin.sandbox' : 'signin'}.ebay.com/SignIn`;

    // OAuth URL that gets encoded into the `ru` parameter
    const oauthUrl = `https://${config.sandbox ? 'auth.sandbox' : 'auth'}.ebay.com/oauth2/authorize`;
    const oauthParams = new URLSearchParams({
      client_id: config.appId,
      response_type: 'code',
      redirect_uri: config.ruName,
      scope: ebayService.getRequiredScopes(),
      prompt: 'login',
    });

    const params = new URLSearchParams({
      ana: '1',
      ru: `${oauthUrl}?${oauthParams.toString()}`,
    });

    const finalUrl = `${baseSignInUrl}?${params.toString()}`;

    console.log('Generated Auth URL:', {
      baseSignInUrl,
      oauthUrl,
      redirectUri: config.ruName,
      scopes: ebayService.getRequiredScopes(),
      finalUrl,
    });

    res.json({ authUrl: finalUrl });
  });

  return router;
}
