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

/** An HTTP error from the Trading API: its error body is XML (or whatever `body` says). */
const tradingHttpError = (
  status: number,
  body = `<?xml version="1.0"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>218</ErrorCode></Errors></GetMyeBaySellingResponse>`,
) => {
  const requestConfig = {
    method: 'post',
    url: 'https://api.sandbox.ebay.com/ws/api.dll',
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
      data: body,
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
  const tokenStore = {
    get: jest.fn().mockResolvedValue({
      accessToken: 'access-token',
      accessTokenExpiresAt: new Date(NOW + 60 * 60 * 1000),
      refreshToken: 'refresh-token',
      refreshTokenExpiresAt: null,
    }),
    replace: jest.fn().mockResolvedValue(true),
  };
  const clients = createEbayClientFactory({
    config: { ...config, sandbox },
    tokenStore,
    accountStore: { get: jest.fn().mockResolvedValue(found), markNeedsReauth: jest.fn() },
    request,
    now: () => NOW,
  });
  const gateway = createEbayGateway({ clients });
  return { gateway, request, tokenStore };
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

  describe('forAccount', () => {
    it('should pass the required scopes to the client factory', async () => {
      // Given
      const clients = { forAccount: jest.fn().mockResolvedValue({}), withAccount: jest.fn() };
      const gateway = createEbayGateway({ clients });

      // When
      await gateway.forAccount(ACCOUNT_ID, { requiredScopes: ['scope/orders'] });

      // Then
      expect(clients.forAccount).toHaveBeenCalledWith(ACCOUNT_ID, {
        requiredScopes: ['scope/orders'],
      });
    });
  });

  describe('getSellerIdentity', () => {
    it('should still read the identity of a CONNECTED account without the fulfillment scope', async () => {
      // Given
      const { gateway, request } = setup();
      request.get.mockResolvedValue({ data: EBAY_USER });

      // When
      const identity = await gateway.getSellerIdentity(ACCOUNT_ID);

      // Then
      expect(ACCOUNT.scopes).not.toContain('https://api.ebay.com/oauth/api_scope/sell.fulfillment');
      expect(identity.ebayUserId).toBe('ebay-user-1');
    });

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
      [429, 'EBAY_RATE_LIMIT'],
      [500, 'EBAY_API_ERROR'],
    ])('should translate an eBay %i into %s', async (status, code) => {
      const { gateway, request } = setup();
      request.get.mockRejectedValue(httpError(status));

      const error = await rejectionOf(gateway.getSellerIdentity(ACCOUNT_ID));

      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe(code);
    });

    it('should refresh once and replay the call when eBay answers 401 on a valid access token', async () => {
      // Given
      const { gateway, request, tokenStore } = setup();
      request.get.mockRejectedValueOnce(httpError(401)).mockResolvedValueOnce({ data: EBAY_USER });
      request.postForm.mockResolvedValue({
        data: {
          access_token: 'new-access-token',
          expires_in: 7200,
          token_type: 'User Access Token',
        },
      });

      // When
      const identity = await gateway.getSellerIdentity(ACCOUNT_ID);

      // Then
      expect(identity.ebayUserId).toBe('ebay-user-1');
      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'access-token',
        expect.objectContaining({ accessToken: 'new-access-token' }),
      );
      expect(request.get).toHaveBeenCalledTimes(2);
      expect(request.get.mock.calls[1][1].headers.Authorization).toBe('Bearer new-access-token');
    });

    it('should answer EBAY_AUTH_EXPIRED when eBay still answers 401 after the refresh', async () => {
      // Given
      const { gateway, request } = setup();
      request.get.mockRejectedValue(httpError(401));
      request.postForm.mockResolvedValue({
        data: {
          access_token: 'new-access-token',
          expires_in: 7200,
          token_type: 'User Access Token',
        },
      });

      // When
      const error = await rejectionOf(gateway.getSellerIdentity(ACCOUNT_ID));

      // Then
      expect(error.code).toBe('EBAY_AUTH_EXPIRED');
      expect(request.get).toHaveBeenCalledTimes(2);
    });

    it('should propagate the client factory errors (unknown account)', async () => {
      const { gateway, request } = setup({ found: null });

      const error = await rejectionOf(gateway.getSellerIdentity(ACCOUNT_ID));

      expect(error.code).toBe('NOT_FOUND');
      expect(request.get).not.toHaveBeenCalled();
    });
  });

  describe('listActiveListings', () => {
    const FR_ACCOUNT: Account = { ...ACCOUNT, marketplaceId: 'EBAY_FR' };
    const PAGINATION = { page: 1, pageSize: 25 };

    const tradingResponse = (inner: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack>${inner}</GetMyeBaySellingResponse>`;

    const itemXml = ({
      id = '110553212345',
      title = 'Vintage lamp',
      price = '12.50',
      available = 2,
      sold = '<QuantitySold>1</QuantitySold>',
      image = '<PictureDetails><GalleryURL>https://i.ebayimg.com/lamp.jpg</GalleryURL></PictureDetails>',
    } = {}) =>
      `<Item>${id ? `<ItemID>${id}</ItemID>` : ''}<Title>${title}</Title>
        <QuantityAvailable>${available}</QuantityAvailable>
        <SellingStatus><CurrentPrice currencyID="EUR">${price}</CurrentPrice>${sold}</SellingStatus>
        <ListingDetails><ViewItemURL>https://www.ebay.fr/itm/${id}</ViewItemURL></ListingDetails>
        ${image}</Item>`;

    const activeList = (items: string[], total: number) =>
      tradingResponse(
        `<ActiveList>${items.length > 0 ? `<ItemArray>${items.join('')}</ItemArray>` : ''}<PaginationResult><TotalNumberOfEntries>${total}</TotalNumberOfEntries></PaginationResult></ActiveList>`,
      );

    const frSetup = () => setup({ found: FR_ACCOUNT });

    const failureResponse = `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><LongMessage>secret-ebay-long-message</LongMessage><ErrorCode>17</ErrorCode><SeverityCode>Error</SeverityCode></Errors></GetMyeBaySellingResponse>`;

    describe('request sent to eBay', () => {
      it('should call the Trading API with the page, the page size and the EBAY_FR site id', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: activeList([], 0) });

        // When
        await gateway.listActiveListings(ACCOUNT_ID, { page: 2, pageSize: 10 });

        // Then
        const [url, body, options] = request.post.mock.calls[0];
        expect(url).toBe('https://api.sandbox.ebay.com/ws/api.dll');
        expect(body).toContain('<ActiveList>');
        expect(body).toMatch(/<Include>\s*true\s*<\/Include>/);
        expect(body).toMatch(/<PageNumber>\s*2\s*<\/PageNumber>/);
        expect(body).toMatch(/<EntriesPerPage>\s*10\s*<\/EntriesPerPage>/);
        expect(options.headers['X-EBAY-API-SITEID']).toBe(71);
      });

      it('should list the active listings of a CONNECTED account without the fulfillment scope', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: activeList([itemXml()], 1) });

        // When
        const page = await gateway.listActiveListings(ACCOUNT_ID, PAGINATION);

        // Then
        expect(FR_ACCOUNT.scopes).not.toContain(
          'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
        );
        expect(page.items).toHaveLength(1);
      });

      it('should fail with INTERNAL_ERROR naming the marketplace, without calling eBay, when it has no site id', async () => {
        // Given
        const { gateway, request } = setup({ found: ACCOUNT });

        // When
        const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

        // Then
        expect(error.code).toBe('INTERNAL_ERROR');
        expect(error.message).toContain('EBAY_DE');
        expect(request.post).not.toHaveBeenCalled();
      });
    });

    describe('response mapping', () => {
      it('should keep the price as the exact decimal string eBay sent', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: activeList([itemXml({ price: '12.50' })], 1) });

        // When
        const { items } = await gateway.listActiveListings(ACCOUNT_ID, PAGINATION);

        // Then
        expect(items[0].price).toEqual({ amount: '12.50', currency: 'EUR' });
      });

      it('should use quantitySold 0 and imageUrl null when eBay omits them', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({
          data: activeList([itemXml({ sold: '', image: '' })], 1),
        });

        // When
        const { items } = await gateway.listActiveListings(ACCOUNT_ID, PAGINATION);

        // Then
        expect(items[0]).toMatchObject({ quantitySold: 0, imageUrl: null });
      });

      it('should return no listing when the seller has none (no ActiveList)', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: tradingResponse('') });

        // When
        const page = await gateway.listActiveListings(ACCOUNT_ID, PAGINATION);

        // Then
        expect(page).toEqual({ items: [], total: 0 });
      });

      it('should reject a listing without ItemID with EBAY_API_ERROR', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: activeList([itemXml({ id: '' })], 1) });

        // When
        const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });
    });

    describe('eBay errors', () => {
      it('should translate a Trading Ack Failure into EBAY_API_ERROR without the eBay message', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: failureResponse });

        // When
        const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

        // Then
        expect(error).toBeInstanceOf(AppError);
        expect(error.code).toBe('EBAY_API_ERROR');
        expect(error.message).not.toContain('secret-ebay');
      });

      it.each([
        [429, 'EBAY_RATE_LIMIT'],
        [500, 'EBAY_API_ERROR'],
        [503, 'EBAY_API_ERROR'],
      ])('should translate an eBay %i into %s', async (status, code) => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockRejectedValue(tradingHttpError(status));

        // When
        const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

        // Then
        expect(error).toBeInstanceOf(AppError);
        expect(error.code).toBe(code);
        expect(error.message).not.toContain('secret-ebay');
      });

      it('should answer EBAY_API_ERROR without the body for a 503 HTML page', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockRejectedValue(
          tradingHttpError(503, '<html><body>Service Unavailable secret-proxy-text</body></html>'),
        );

        // When
        const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

        // Then
        expect(error).toBeInstanceOf(AppError);
        expect(error.code).toBe('EBAY_API_ERROR');
        expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(
          'secret-proxy-text',
        );
      });

      it('should answer EBAY_API_ERROR without the body for a 503 JSON body', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockRejectedValue(tradingHttpError(503, '{"error":"secret-json-text"}'));

        // When
        const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

        // Then
        expect(error).toBeInstanceOf(AppError);
        expect(error.code).toBe('EBAY_API_ERROR');
        expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(
          'secret-json-text',
        );
      });
    });

    describe('401 from eBay', () => {
      const refreshResponse = {
        data: {
          access_token: 'new-access-token',
          expires_in: 7200,
          token_type: 'User Access Token',
        },
      };

      it('should refresh once, replay the call with the new token and return the listings when eBay answers 401', async () => {
        // Given
        const { gateway, request, tokenStore } = frSetup();
        request.post
          .mockRejectedValueOnce(tradingHttpError(401))
          .mockResolvedValueOnce({ data: activeList([itemXml()], 1) });
        request.postForm.mockResolvedValue(refreshResponse);

        // When
        const page = await gateway.listActiveListings(ACCOUNT_ID, PAGINATION);

        // Then
        expect(page.total).toBe(1);
        expect(page.items).toHaveLength(1);
        expect(request.postForm).toHaveBeenCalledTimes(1);
        expect(tokenStore.replace).toHaveBeenCalledWith(
          ACCOUNT_ID,
          'access-token',
          expect.objectContaining({ accessToken: 'new-access-token' }),
        );
        expect(request.post).toHaveBeenCalledTimes(2);
        const firstOptions = request.post.mock.calls[0][2];
        const replayOptions = request.post.mock.calls[1][2];
        expect(firstOptions.headers['X-EBAY-API-IAF-TOKEN']).toBe('access-token');
        expect(replayOptions.headers['X-EBAY-API-IAF-TOKEN']).toBe('new-access-token');
      });

      it('should answer EBAY_AUTH_EXPIRED after exactly two Trading calls and one refresh when eBay still answers 401', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockRejectedValue(tradingHttpError(401));
        request.postForm.mockResolvedValue(refreshResponse);

        // When
        const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

        // Then
        expect(error.code).toBe('EBAY_AUTH_EXPIRED');
        expect(request.post).toHaveBeenCalledTimes(2);
        expect(request.postForm).toHaveBeenCalledTimes(1);
      });
    });
  });
});
