import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { Account } from '../../store/accountStore';
import type { EbayHttpRequest } from '../ebayApi';
import { createEbayClientFactory } from '../ebayClient';
import { createEbayGateway } from '.';

const config: EbayConfig = {
  appId: 'TestApp-1234567890',
  certId: 'cert',
  devId: 'dev',
  sandbox: true,
  marketplaceId: 'EBAY_FR',
  ruName: 'Test-RuName',
};
const NOW = 1_800_000_000_000;
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';

const ACCOUNT: Account = {
  id: ACCOUNT_ID,
  label: 'Shop',
  status: 'CONNECTED',
  ebayUserId: 'ebay-user-1',
  marketplaceId: 'EBAY_DE',
  scopes: ['scope/a'],
  createdAt: new Date(NOW),
};

const fakeRequest = () => {
  const request = {
    instance: {},
    get: jest.fn().mockRejectedValue(new Error('unexpected get')),
    post: jest.fn().mockRejectedValue(new Error('unexpected post')),
    postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
    put: jest.fn().mockRejectedValue(new Error('unexpected put')),
    delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
  };
  return request as typeof request & EbayHttpRequest;
};

const httpError = (status: number) => {
  const requestConfig = {
    method: 'get',
    url: 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/',
    headers: new AxiosHeaders({ Authorization: 'Bearer access-token' }),
  } as InternalAxiosRequestConfig;
  return new AxiosError(
    'failed',
    'ERR_BAD_RESPONSE',
    requestConfig,
    {},
    {
      status,
      statusText: '',
      headers: {},
      config: requestConfig,
      data: { errors: [{ errorId: 1, message: 'nope' }] },
    },
  );
};

const rejectionOf = async (promise: Promise<unknown>): Promise<AppError> => {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the promise to reject');
};

/** Real client factory on fake stores (valid token) and a fake HTTP layer. */
const setup = ({ sandbox = true, found = ACCOUNT as Account | null } = {}) => {
  const request = fakeRequest();
  const clients = createEbayClientFactory({
    config: { ...config, sandbox },
    tokenStore: {
      get: jest.fn().mockResolvedValue({
        accessToken: 'access-token',
        accessTokenExpiresAt: new Date(NOW + 60 * 60 * 1000),
        refreshToken: 'refresh-token',
        refreshTokenExpiresAt: null,
      }),
      save: jest.fn(),
    },
    accountStore: { get: jest.fn().mockResolvedValue(found), setStatus: jest.fn() },
    request,
    now: () => NOW,
  });
  const gateway = createEbayGateway({ clients, config: { ...config, sandbox } });
  return { gateway, request };
};

/** What eBay's commerce.identity getUser returns, personal data included. */
const EBAY_USER = {
  userId: 'ebay-user-1',
  username: 'seller_shop',
  accountType: 'BUSINESS',
  registrationMarketplaceId: 'EBAY_DE',
  status: 'CONFIRMED',
  businessAccount: {
    name: 'Shop GmbH',
    email: 'private@example.com',
    primaryPhone: { number: '0123456789' },
    address: { addressLine1: 'Private street 1' },
  },
};

describe('createEbayGateway', () => {
  it('should expose the client factory for later phases', () => {
    const { gateway } = setup();

    expect(typeof gateway.forAccount).toBe('function');
  });

  describe('getSellerIdentity', () => {
    it.each([
      [true, 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/'],
      [false, 'https://apiz.ebay.com/commerce/identity/v1/user/'],
    ])('should call getUser with the account access token (sandbox=%s)', async (sandbox, url) => {
      const { gateway, request } = setup({ sandbox });
      request.get.mockResolvedValue({ data: EBAY_USER });

      await gateway.getSellerIdentity(ACCOUNT_ID);

      const [calledUrl, options] = request.get.mock.calls[0];
      expect(calledUrl).toBe(url);
      expect(options.headers.Authorization).toBe('Bearer access-token');
    });

    it('should return the seller identity in the gateway format, never the raw eBay JSON', async () => {
      const { gateway, request } = setup();
      request.get.mockResolvedValue({ data: EBAY_USER });

      await expect(gateway.getSellerIdentity(ACCOUNT_ID)).resolves.toEqual({
        accountId: ACCOUNT_ID,
        ebayUserId: 'ebay-user-1',
        username: 'seller_shop',
        accountType: 'BUSINESS',
        registrationMarketplaceId: 'EBAY_DE',
      });
    });

    it('should set the optional fields to null when eBay omits them', async () => {
      const { gateway, request } = setup();
      request.get.mockResolvedValue({ data: { userId: 'ebay-user-1', username: 'seller' } });

      await expect(gateway.getSellerIdentity(ACCOUNT_ID)).resolves.toEqual({
        accountId: ACCOUNT_ID,
        ebayUserId: 'ebay-user-1',
        username: 'seller',
        accountType: null,
        registrationMarketplaceId: null,
      });
    });

    it.each([
      ['no user id', { username: 'seller' }],
      ['no username', { userId: 'ebay-user-1' }],
      ['a non-string user id', { userId: 42, username: 'seller' }],
      ['an empty body', ''],
    ])('should reject a response with %s', async (_label, data) => {
      const { gateway, request } = setup();
      request.get.mockResolvedValue({ data });

      const error = await rejectionOf(gateway.getSellerIdentity(ACCOUNT_ID));

      expect(error.code).toBe('EBAY_API_ERROR');
    });

    it.each([
      [401, 'EBAY_AUTH_EXPIRED'],
      [429, 'EBAY_RATE_LIMIT'],
      [500, 'EBAY_API_ERROR'],
    ])('should translate an eBay %i into %s', async (status, code) => {
      const { gateway, request } = setup();
      request.get.mockRejectedValue(httpError(status));

      const error = await rejectionOf(gateway.getSellerIdentity(ACCOUNT_ID));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe(code);
    });

    it('should propagate the client factory errors (unknown account)', async () => {
      const { gateway, request } = setup({ found: null });

      const error = await rejectionOf(gateway.getSellerIdentity(ACCOUNT_ID));

      expect(error.code).toBe('NOT_FOUND');
      expect(request.get).not.toHaveBeenCalled();
    });
  });

  describe('getActiveListings (legacy single-account route)', () => {
    it.each([
      [true, 'https://api.sandbox.ebay.com/sell/marketplace/v1/item'],
      [false, 'https://api.ebay.com/sell/marketplace/v1/item'],
    ])(
      'should GET the active listings with the account token and marketplace (sandbox=%s)',
      async (sandbox, url) => {
        const { gateway, request } = setup({ sandbox });
        request.get.mockResolvedValue({ data: { total: 1, items: [{ sku: 'A' }] } });

        await expect(gateway.getActiveListings(ACCOUNT_ID)).resolves.toEqual({
          total: 1,
          items: [{ sku: 'A' }],
        });

        expect(request.get).toHaveBeenCalledWith(url, {
          headers: {
            Authorization: 'Bearer access-token',
            'Content-Type': 'application/json',
            'X-EBAY-C-MARKETPLACE-ID': 'EBAY_DE',
          },
          params: { limit: 100, offset: 0, filter: 'status:{ACTIVE}' },
        });
      },
    );

    it('should translate an eBay failure', async () => {
      const { gateway, request } = setup();
      request.get.mockRejectedValue(httpError(503));

      const error = await rejectionOf(gateway.getActiveListings(ACCOUNT_ID));

      expect(error.code).toBe('EBAY_API_ERROR');
    });
  });
});
