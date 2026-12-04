import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import { UnreadableTokenError } from '../../store/tokenStore';
import { EbayService } from '.';

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const EXPIRES_AT = new Date('2026-12-03T12:00:00.000Z');

const config: EbayConfig = {
  appId: 'App-123',
  certId: 'Cert-456',
  devId: 'Dev-789',
  ruName: 'My-RuName',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
};

const setup = () => {
  const ebay = { getActiveListings: jest.fn().mockResolvedValue({ total: 0 }) };
  const tokenStore = {
    get: jest.fn().mockResolvedValue({
      accessToken: 'secret-access',
      accessTokenExpiresAt: EXPIRES_AT,
      refreshToken: 'secret-refresh',
      refreshTokenExpiresAt: null,
    }),
  };
  const service = new EbayService(config, { ebay, tokenStore, accountId: ACCOUNT_ID });
  return { service, ebay, tokenStore };
};

describe('EbayService (legacy single-account routes)', () => {
  it('should expose its eBay configuration', () => {
    expect(setup().service.config).toBe(config);
  });

  it('should touch neither eBay nor the store on construction', () => {
    const { ebay, tokenStore } = setup();

    expect(ebay.getActiveListings).not.toHaveBeenCalled();
    expect(tokenStore.get).not.toHaveBeenCalled();
  });

  describe('getActiveListings', () => {
    it('should read the listings of the default account through the eBay gateway', async () => {
      const { service, ebay } = setup();

      await expect(service.getActiveListings()).resolves.toEqual({ total: 0 });

      expect(ebay.getActiveListings).toHaveBeenCalledWith(ACCOUNT_ID);
    });

    it('should propagate the gateway errors', async () => {
      const { service, ebay } = setup();
      const failure = new AppError('EBAY_AUTH_REQUIRED', 'eBay authentication required');
      ebay.getActiveListings.mockRejectedValue(failure);

      await expect(service.getActiveListings()).rejects.toBe(failure);
    });
  });

  describe('getStatus', () => {
    it('should report the stored access token expiry of the default account, never the token', async () => {
      const { service, tokenStore } = setup();

      const status = await service.getStatus();

      expect(status).toEqual({
        hasToken: true,
        tokenExpiration: EXPIRES_AT.getTime(),
      });
      expect(JSON.stringify(status)).not.toContain('secret');
      expect(tokenStore.get).toHaveBeenCalledWith(ACCOUNT_ID);
    });

    it('should report no token when the default account has none', async () => {
      const { service, tokenStore } = setup();
      tokenStore.get.mockResolvedValue(null);

      await expect(service.getStatus()).resolves.toEqual({
        hasToken: false,
        tokenExpiration: null,
      });
    });

    it('should report no token when the stored tokens are unreadable', async () => {
      const { service, tokenStore } = setup();
      tokenStore.get.mockRejectedValue(new UnreadableTokenError(ACCOUNT_ID));

      await expect(service.getStatus()).resolves.toMatchObject({ hasToken: false });
    });

    it('should propagate any other store failure', async () => {
      const { service, tokenStore } = setup();
      const failure = new Error('database down');
      tokenStore.get.mockRejectedValue(failure);

      await expect(service.getStatus()).rejects.toBe(failure);
    });
  });
});
