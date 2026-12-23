import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { AppError } from '../../errors';
import type { Account } from '../../store/accountStore';
import { EBAY_CONFIG } from '../../testing/fixtures';
import type { EbayHttpRequest } from '../ebayApi';
import { createEbayClientFactory } from '../ebayClient';
import type { OrderQuery } from '../ebayOrders';
import { FULFILLMENT_SCOPE } from '../scopes';
import { createEbayGateway } from '.';

const config = EBAY_CONFIG;
const INVENTORY_READ_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly';
const INVENTORY_WRITE_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.inventory';
const NOW = 1_800_000_000_000;
const ENDED_SINCE = new Date(NOW - 30 * 24 * 60 * 60 * 1000).toISOString();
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

const httpError = (
  status: number,
  body: unknown = { errors: [{ errorId: 1, message: 'nope' }] },
) => {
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
      data: body,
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

/** A real Trading answer (HTTP 200) refusing the IAF token as expired. */
const tokenRefusedResponse = (root: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><${root} xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>21917053</ErrorCode></Errors></${root}>`;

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

const LAMP = 'https://i.ebayimg.com/lamp.jpg';
const SIDE = 'https://i.ebayimg.com/lamp-side.jpg';
const STOCK = 'https://pics.ebaystatic.com/aw/pics/stockimage1.jpg';

/** PictureDetails as eBay sends it: GetItem and GetSellerList carry PictureURL, no GalleryURL. */
const pictureDetails = ({ gallery, pictures = [] }: { gallery?: string; pictures?: string[] }) =>
  `<PictureDetails>${gallery ? `<GalleryURL>${gallery}</GalleryURL>` : ''}${pictures
    .map((url) => `<PictureURL>${url}</PictureURL>`)
    .join('')}</PictureDetails>`;

/** Label, PictureDetails sent by eBay, expected imageUrl. */
const PICTURE_CASES: Array<[string, string, string | null]> = [
  ['the first of several PictureURL', pictureDetails({ pictures: [SIDE, LAMP] }), SIDE],
  ['the single PictureURL (a string, not a list)', pictureDetails({ pictures: [LAMP] }), LAMP],
  ['null when PictureDetails has no photo', pictureDetails({}), null],
  [
    'the first PictureURL that is not the stock image',
    pictureDetails({ pictures: [STOCK, LAMP, SIDE] }),
    LAMP,
  ],
  [
    'the PictureURL when GalleryURL is the stock image',
    pictureDetails({ gallery: STOCK, pictures: [LAMP] }),
    LAMP,
  ],
  [
    'null when every photo is the stock image',
    pictureDetails({ gallery: STOCK, pictures: [STOCK, STOCK] }),
    null,
  ],
];

describe('createEbayGateway', () => {
  it.each(['forAccount', 'withAccount'])(
    'should expose only its business methods, not the client factory (%s)',
    (method) => {
      // Given
      const { gateway } = setup();

      // Then
      expect(gateway).not.toHaveProperty(method);
    },
  );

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

    it.each([
      ['an HTML page', '<html><body>Service Unavailable secret-body-marker</body></html>'],
      ['a JSON object', { error: 'secret-body-marker' }],
      ['an XML string', '<error><message>secret-body-marker</message></error>'],
      ['an empty string', ''],
    ])('should answer EBAY_API_ERROR without the body for a 503 with %s', async (_label, body) => {
      // Given
      const { gateway, request } = setup();
      request.get.mockRejectedValue(httpError(503, body));

      // When
      const error = await rejectionOf(gateway.getSellerIdentity(ACCOUNT_ID));

      // Then
      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('EBAY_API_ERROR');
      expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(
        'secret-body-marker',
      );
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
    const FR_ACCOUNT: Account = {
      ...ACCOUNT,
      marketplaceId: 'EBAY_FR',
      scopes: ['scope/a', INVENTORY_READ_SCOPE],
    };
    const PAGINATION = { page: 1, pageSize: 25 };

    const tradingResponse = (inner: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack>${inner}</GetMyeBaySellingResponse>`;

    const itemXml = ({
      id = '110553212345',
      title = 'Vintage lamp',
      price = '12.50',
      quantity = '3',
      available = '99',
      sold = '<QuantitySold>1</QuantitySold>',
      image = '<PictureDetails><GalleryURL>https://i.ebayimg.com/lamp.jpg</GalleryURL></PictureDetails>',
      extra = '',
    } = {}) =>
      `<Item>${id ? `<ItemID>${id}</ItemID>` : ''}<Title>${title}</Title>${extra}
        <Quantity>${quantity}</Quantity><QuantityAvailable>${available}</QuantityAvailable>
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
        const { gateway, request } = setup({
          found: { ...ACCOUNT, scopes: ['scope/a', INVENTORY_READ_SCOPE] },
        });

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

      it('should map sku to the SKU of the item', async () => {
        const extra = '<SKU>LAMP-1</SKU>';
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: activeList([itemXml({ extra })], 1) });

        // When
        const { items } = await gateway.listActiveListings(ACCOUNT_ID, PAGINATION);

        // Then
        expect(items[0].sku).toBe('LAMP-1');
      });

      it('should compute the quantity as Quantity minus QuantitySold, ignoring QuantityAvailable', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({
          data: activeList(
            [itemXml({ quantity: '5', available: '99', sold: '<QuantitySold>2</QuantitySold>' })],
            1,
          ),
        });

        // When
        const { items } = await gateway.listActiveListings(ACCOUNT_ID, PAGINATION);

        // Then
        expect(items[0]).toMatchObject({ quantityAvailable: 3, quantitySold: 2 });
      });

      it.each([
        ['absent', ''],
        [
          'not an integer',
          '<PaginationResult><TotalNumberOfEntries>abc</TotalNumberOfEntries></PaginationResult>',
        ],
        [
          'empty',
          '<PaginationResult><TotalNumberOfEntries></TotalNumberOfEntries></PaginationResult>',
        ],
      ])(
        'should reject the answer with EBAY_API_ERROR when the total is %s in an ActiveList',
        async (_label, pagination) => {
          // Given
          const { gateway, request } = frSetup();
          request.post.mockResolvedValue({
            data: tradingResponse(
              `<ActiveList><ItemArray>${itemXml()}</ItemArray>${pagination}</ActiveList>`,
            ),
          });

          // When
          const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

          // Then
          expect(error.code).toBe('EBAY_API_ERROR');
        },
      );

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

    describe('imageUrl', () => {
      it.each([
        ['GalleryURL over PictureURL', pictureDetails({ gallery: LAMP, pictures: [SIDE] }), LAMP],
        [
          'the PictureURL when GalleryURL is the stock image',
          pictureDetails({ gallery: STOCK, pictures: [SIDE] }),
          SIDE,
        ],
        ['null when GalleryURL is the stock image alone', pictureDetails({ gallery: STOCK }), null],
      ])('should use %s', async (_label, image, expected) => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: activeList([itemXml({ image })], 1) });

        // When
        const { items } = await gateway.listActiveListings(ACCOUNT_ID, PAGINATION);

        // Then
        expect(items[0].imageUrl).toBe(expected);
      });
    });

    describe('required fields', () => {
      it.each([
        ['Title', (xml: string) => xml.replace(/<Title>.*?<\/Title>/, '')],
        ['CurrentPrice', (xml: string) => xml.replace(/<CurrentPrice.*?<\/CurrentPrice>/, '')],
        ['an empty CurrentPrice', (xml: string) => xml.replace('>12.50<', '><')],
        ['currencyID', (xml: string) => xml.replace(' currencyID="EUR"', '')],
        [
          'Quantity and QuantityAvailable',
          (xml: string) =>
            xml
              .replace(/<Quantity>.*?<\/Quantity>/, '')
              .replace(/<QuantityAvailable>.*?<\/QuantityAvailable>/, ''),
        ],
        ['a non-numeric Quantity', () => itemXml({ quantity: 'abc' })],
        ['a decimal Quantity', () => itemXml({ quantity: '1.5' })],
        ['a negative Quantity', () => itemXml({ quantity: '-1' })],
        [
          'a Quantity lower than QuantitySold',
          () => itemXml({ quantity: '1', sold: '<QuantitySold>2</QuantitySold>' }),
        ],
        ['a non-numeric QuantitySold', () => itemXml({ sold: '<QuantitySold>abc</QuantitySold>' })],
        ['a negative QuantitySold', () => itemXml({ sold: '<QuantitySold>-2</QuantitySold>' })],
      ])(
        'should reject the whole call with EBAY_API_ERROR when a listing has %s missing or invalid',
        async (_label, break_) => {
          // Given
          const { gateway, request } = frSetup();
          request.post.mockResolvedValue({
            data: activeList([itemXml({ id: '110553212399' }), break_(itemXml())], 2),
          });

          // When
          const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

          // Then
          expect(error).toBeInstanceOf(AppError);
          expect(error.code).toBe('EBAY_API_ERROR');
        },
      );
    });

    describe('eBay errors', () => {
      it.each(['218050', '518'])(
        'should translate the Trading quota error %s (HTTP 200) into EBAY_RATE_LIMIT without the eBay message',
        async (code) => {
          // Given
          const { gateway, request } = frSetup();
          request.post.mockResolvedValue({
            data: failureResponse.replace(
              '<ErrorCode>17</ErrorCode>',
              `<ErrorCode>${code}</ErrorCode>`,
            ),
          });

          // When
          const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

          // Then
          expect(error).toBeInstanceOf(AppError);
          expect(error.code).toBe('EBAY_RATE_LIMIT');
          expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(
            'secret-ebay',
          );
        },
      );

      it.each(['218050', '518'])(
        'should translate the quota error %s into EBAY_RATE_LIMIT when it is not the first error',
        async (code) => {
          // Given
          const { gateway, request } = frSetup();
          request.post.mockResolvedValue({
            data: failureResponse.replace(
              '</Errors>',
              `</Errors><Errors><ShortMessage>quota</ShortMessage><ErrorCode>${code}</ErrorCode></Errors>`,
            ),
          });

          // When
          const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

          // Then
          expect(error.code).toBe('EBAY_RATE_LIMIT');
        },
      );

      it('should translate a Trading Ack Failure (HTTP 200) into EBAY_REQUEST_REJECTED without the eBay message', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: failureResponse });

        // When
        const error = await rejectionOf(gateway.listActiveListings(ACCOUNT_ID, PAGINATION));

        // Then
        expect(error).toBeInstanceOf(AppError);
        expect(error.code).toBe('EBAY_REQUEST_REJECTED');
        expect(error.details).toEqual({ ebayErrorCode: 17 });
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

      it('should refresh once, replay the call with the new token and return the listings when eBay refuses the token (Ack Failure)', async () => {
        // Given
        const { gateway, request, tokenStore } = frSetup();
        request.post
          .mockResolvedValueOnce({ data: tokenRefusedResponse('GetMyeBaySellingResponse') })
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

      it('should answer EBAY_AUTH_EXPIRED after exactly two Trading calls and one refresh when eBay refuses the token again (Ack Failure)', async () => {
        // Given
        const { gateway, request } = frSetup();
        request.post.mockResolvedValue({ data: tokenRefusedResponse('GetMyeBaySellingResponse') });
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

  describe('listActiveListings search (q)', () => {
    const FR_ACCOUNT: Account = {
      ...ACCOUNT,
      marketplaceId: 'EBAY_FR',
      scopes: ['scope/a', INVENTORY_READ_SCOPE],
    };

    const item = (id: number, title: string, extra = '') =>
      `<Item><ItemID>${id}</ItemID><Title>${title}</Title><Quantity>3</Quantity>${extra}<SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold></SellingStatus></Item>`;

    const variation = (sku: string) =>
      `<Variations><Variation><SKU>${sku}</SKU><StartPrice currencyID="EUR">9.00</StartPrice><Quantity>2</Quantity><SellingStatus><QuantitySold>0</QuantitySold></SellingStatus></Variation></Variations>`;

    const activePage = (items: string[], total: number) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><ActiveList>${items.length > 0 ? `<ItemArray>${items.join('')}</ItemArray>` : ''}<PaginationResult><TotalNumberOfEntries>${total}</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>`;

    const pageNumbersSent = (request: { post: jest.Mock }) =>
      request.post.mock.calls
        .map(([, body]) => Number(/<PageNumber>\s*(\d+)\s*<\/PageNumber>/.exec(body)?.[1]))
        .sort((a, b) => a - b);

    it('should read the pages of 200 entries and keep the listings whose title contains q, whatever its case', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockImplementation(async (_url: string, body: string) => {
        const page = Number(/<PageNumber>\s*(\d+)\s*<\/PageNumber>/.exec(body)?.[1]);
        return {
          data:
            page === 1
              ? activePage([item(1, 'Vintage LAMP'), item(2, 'Chair')], 450)
              : page === 2
                ? activePage([item(3, 'Desk lamp shade')], 450)
                : activePage([item(4, 'Table')], 450),
        };
      });

      // When
      const result = await gateway.listActiveListings(ACCOUNT_ID, {
        page: 1,
        pageSize: 25,
        q: 'lamp',
      });

      // Then
      expect(request.post).toHaveBeenCalledTimes(3);
      expect(pageNumbersSent(request)).toEqual([1, 2, 3]);
      expect(request.post.mock.calls[0][1]).toMatch(/<EntriesPerPage>\s*200\s*<\/EntriesPerPage>/);
      expect(result.items.map((listing) => listing.id)).toEqual(['1', '3']);
      expect(result.total).toBe(2);
    });

    it('should match the SKU of the listing exactly, case included', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({
        data: activePage(
          [
            item(1, 'Chair', '<SKU>AB-12</SKU>'),
            item(2, 'Table', '<SKU>ab-12</SKU>'),
            item(3, 'Desk', '<SKU>AB-123</SKU>'),
          ],
          3,
        ),
      });

      // When
      const result = await gateway.listActiveListings(ACCOUNT_ID, {
        page: 1,
        pageSize: 25,
        q: 'AB-12',
      });

      // Then
      expect(result.items.map((listing) => listing.id)).toEqual(['1']);
      expect(result.total).toBe(1);
    });

    it('should match the SKU of a variation exactly', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({
        data: activePage(
          [item(1, 'T-shirt', variation('TS-0')), item(2, 'Mug', variation('MU-0'))],
          2,
        ),
      });

      // When
      const result = await gateway.listActiveListings(ACCOUNT_ID, {
        page: 1,
        pageSize: 25,
        q: 'TS-0',
      });

      // Then
      expect(result.items.map((listing) => listing.id)).toEqual(['1']);
      expect(result.items[0].hasVariations).toBe(true);
      expect(result.items[0].variations).toEqual([
        {
          sku: 'TS-0',
          attributes: {},
          price: { amount: '9.00', currency: 'EUR' },
          quantityAvailable: 2,
          quantitySold: 0,
        },
      ]);
    });

    it('should paginate the matches itself, in eBay order, and count them all in total', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({
        data: activePage(
          [1, 2, 3, 4, 5].map((id) => item(id, `Lamp ${id}`)),
          5,
        ),
      });

      // When
      const result = await gateway.listActiveListings(ACCOUNT_ID, {
        page: 2,
        pageSize: 2,
        q: 'lamp',
      });

      // Then
      expect(result.items.map((listing) => listing.id)).toEqual(['3', '4']);
      expect(result.total).toBe(5);
    });

    it('should return an empty page when nothing matches', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({ data: activePage([item(1, 'Chair')], 1) });

      // When
      const result = await gateway.listActiveListings(ACCOUNT_ID, {
        page: 1,
        pageSize: 25,
        q: 'lamp',
      });

      // Then
      expect(result).toEqual({ items: [], total: 0 });
    });

    it('should reject a search over 125 pages with LISTING_SEARCH_TOO_LARGE after a single call', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({ data: activePage([item(1, 'Lamp')], 25_001) });

      // When
      const error = await rejectionOf(
        gateway.listActiveListings(ACCOUNT_ID, { page: 1, pageSize: 25, q: 'lamp' }),
      );

      // Then
      expect(error.code).toBe('LISTING_SEARCH_TOO_LARGE');
      expect(error.details).toEqual({ limit: 25_000 });
      expect(error.message).not.toContain('endedSince');
      expect(request.post).toHaveBeenCalledTimes(1);
    });

    it.each(['218050', '518'])(
      'should reject with EBAY_RATE_LIMIT when page 2 answers the Trading quota error %s',
      async (code) => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        const quota = `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors></GetMyeBaySellingResponse>`;
        request.post.mockImplementation(async (_url: string, body: string) => ({
          data: /<PageNumber>\s*1\s*<\/PageNumber>/.test(body)
            ? activePage([item(1, 'Lamp')], 450)
            : quota,
        }));

        // When
        const error = await rejectionOf(
          gateway.listActiveListings(ACCOUNT_ID, { page: 1, pageSize: 25, q: 'lamp' }),
        );

        // Then
        expect(error.code).toBe('EBAY_RATE_LIMIT');
        expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(
          'secret-ebay',
        );
      },
    );

    it('should accept a search of exactly 125 pages', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({ data: activePage([item(1, 'Lamp')], 25_000) });

      // When
      await gateway.listActiveListings(ACCOUNT_ID, { page: 1, pageSize: 25, q: 'lamp' });

      // Then
      expect(request.post).toHaveBeenCalledTimes(125);
    });
  });

  describe('listEndedListings', () => {
    const FR_ACCOUNT: Account = {
      ...ACCOUNT,
      marketplaceId: 'EBAY_FR',
      scopes: ['scope/a', INVENTORY_READ_SCOPE],
    };

    const item = ({
      id = 1,
      title = 'Vintage lamp',
      extra = '',
      quantity = '3',
      sold = '1',
      price = '12.5',
      image = pictureDetails({ pictures: [LAMP] }),
    } = {}) =>
      `<Item><ItemID>${id}</ItemID><Title>${title}</Title><Quantity>${quantity}</Quantity>${extra}<SellingStatus><CurrentPrice currencyID="EUR">${price}</CurrentPrice><QuantitySold>${sold}</QuantitySold><ListingStatus>Completed</ListingStatus></SellingStatus><ListingDetails><ViewItemURL>https://www.ebay.de/itm/${id}</ViewItemURL></ListingDetails>${image}<Description>SECRET-DESCRIPTION</Description></Item>`;

    const variation = (sku: string, price: string, quantity: string, sold: string) =>
      `<Variations><Variation><SKU>${sku}</SKU><StartPrice currencyID="EUR">${price}</StartPrice><Quantity>${quantity}</Quantity><SellingStatus><QuantitySold>${sold}</QuantitySold></SellingStatus></Variation></Variations>`;

    const sellerList = (items: string[], total: string | number | null, pages = 1) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetSellerListResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack>${items.length > 0 ? `<ItemArray>${items.join('')}</ItemArray>` : ''}${total === null ? '' : `<PaginationResult><TotalNumberOfEntries>${total}</TotalNumberOfEntries><TotalNumberOfPages>${pages}</TotalNumberOfPages></PaginationResult>`}</GetSellerListResponse>`;

    const pageOf = (body: string) =>
      Number(/<PageNumber>\s*(\d+)\s*<\/PageNumber>/.exec(body)?.[1]);

    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    describe('request sent to eBay', () => {
      it('should ask GetSellerList from endedSince to now, variations included, most recent end first', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({ data: sellerList([], 0, 0) });

        // When
        await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 3,
          pageSize: 10,
        });

        // Then
        expect(request.post).toHaveBeenCalledTimes(1);
        const [url, body, options] = request.post.mock.calls[0];
        expect(url).toBe('https://api.sandbox.ebay.com/ws/api.dll');
        expect(options.headers['X-EBAY-API-SITEID']).toBe(71);
        expect(body).toContain('GetSellerListRequest');
        expect(body).toMatch(new RegExp(`<EndTimeFrom>\\s*${ENDED_SINCE}\\s*</EndTimeFrom>`));
        expect(body).toMatch(
          new RegExp(`<EndTimeTo>\\s*${new Date(NOW).toISOString()}\\s*</EndTimeTo>`),
        );
        expect(body).toMatch(/<IncludeVariations>\s*true\s*<\/IncludeVariations>/);
        expect(body).toMatch(/<DetailLevel>\s*ReturnAll\s*<\/DetailLevel>/);
        expect(body).toMatch(/<Sort>\s*1\s*<\/Sort>/);
        expect(body).toMatch(/<PageNumber>\s*3\s*<\/PageNumber>/);
        expect(body).toMatch(/<EntriesPerPage>\s*10\s*<\/EntriesPerPage>/);
      });

      it('should refuse an account without the inventory read scope, without calling eBay', async () => {
        // Given
        const { gateway, request } = setup({ found: { ...FR_ACCOUNT, scopes: ['scope/a'] } });

        // When
        const error = await rejectionOf(
          gateway.listEndedListings(ACCOUNT_ID, { endedSince: ENDED_SINCE, page: 1, pageSize: 25 }),
        );

        // Then
        expect(error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(request.post).not.toHaveBeenCalled();
      });
    });

    describe('without q', () => {
      it('should map the items to ENDED listings and give the total eBay counts', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({
          data: sellerList([item({ id: 7, price: '13.5', quantity: '5', sold: '2' })], 42, 2),
        });

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 1,
          pageSize: 25,
        });

        // Then
        expect(result.total).toBe(42);
        expect(result.items).toEqual([
          {
            id: '7',
            title: 'Vintage lamp',
            price: { amount: '13.50', currency: 'EUR' },
            quantityAvailable: 3,
            quantitySold: 2,
            url: 'https://www.sandbox.ebay.fr/itm/7',
            imageUrl: LAMP,
            status: 'ENDED',
            hasVariations: false,
            sku: null,
            variations: [],
          },
        ]);
      });

      it('should map sku to the SKU of the item', async () => {
        const extra = '<SKU>LAMP-1</SKU>';
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({ data: sellerList([item({ extra })], 1) });

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 1,
          pageSize: 25,
        });

        // Then
        expect(result.items[0].sku).toBe('LAMP-1');
      });

      it('should take the lowest variation price and sum the variation quantities', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        const variations = `<Variations><Variation><SKU>A</SKU><StartPrice currencyID="EUR">9.00</StartPrice><Quantity>4</Quantity><SellingStatus><QuantitySold>1</QuantitySold></SellingStatus></Variation><Variation><SKU>B</SKU><StartPrice currencyID="EUR">7.5</StartPrice><Quantity>3</Quantity><SellingStatus><QuantitySold>3</QuantitySold></SellingStatus></Variation></Variations>`;
        request.post.mockResolvedValue({ data: sellerList([item({ extra: variations })], 1) });

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 1,
          pageSize: 25,
        });

        // Then
        expect(result.items[0]).toMatchObject({
          hasVariations: true,
          price: { amount: '7.50', currency: 'EUR' },
          quantityAvailable: 3,
          quantitySold: 4,
          variations: [
            {
              sku: 'A',
              attributes: {},
              price: { amount: '9.00', currency: 'EUR' },
              quantityAvailable: 3,
              quantitySold: 1,
            },
            {
              sku: 'B',
              attributes: {},
              price: { amount: '7.50', currency: 'EUR' },
              quantityAvailable: 0,
              quantitySold: 3,
            },
          ],
        });
      });

      it.each(PICTURE_CASES)('should use %s as imageUrl', async (_label, image, expected) => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({ data: sellerList([item({ image })], 1) });

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 1,
          pageSize: 25,
        });

        // Then
        expect(result.items[0].imageUrl).toBe(expected);
      });

      it('should return no listing when eBay sends no ItemArray and a total of 0', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({ data: sellerList([], 0, 0) });

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 1,
          pageSize: 25,
        });

        // Then
        expect(result).toEqual({ items: [], total: 0 });
      });

      it('should never expose the description of an item', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({ data: sellerList([item()], 1) });

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 1,
          pageSize: 25,
        });

        // Then
        expect(JSON.stringify(result)).not.toContain('SECRET-DESCRIPTION');
      });

      it.each([
        ['absent', null],
        ['not a number', 'abc'],
        ['empty', ''],
      ])(
        'should reject the answer with EBAY_API_ERROR when the total is %s',
        async (_label, total) => {
          // Given
          const { gateway, request } = setup({ found: FR_ACCOUNT });
          request.post.mockResolvedValue({ data: sellerList([item()], total) });

          // When
          const error = await rejectionOf(
            gateway.listEndedListings(ACCOUNT_ID, {
              endedSince: ENDED_SINCE,
              page: 1,
              pageSize: 25,
            }),
          );

          // Then
          expect(error.code).toBe('EBAY_API_ERROR');
        },
      );
    });

    describe('with q', () => {
      it('should read the pages of 100 entries one after the other and keep the matches', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockImplementation(async (_url: string, body: string) => ({
          data:
            pageOf(body) === 1
              ? sellerList(
                  [item({ id: 1, title: 'Old LAMP' }), item({ id: 2, title: 'Chair' })],
                  150,
                  2,
                )
              : sellerList([item({ id: 3, title: 'Desk lamp' })], 150, 2),
        }));

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 1,
          pageSize: 25,
          q: 'lamp',
        });

        // Then
        expect(request.post.mock.calls.map(([, body]) => pageOf(body))).toEqual([1, 2]);
        expect(request.post.mock.calls[0][1]).toMatch(
          /<EntriesPerPage>\s*100\s*<\/EntriesPerPage>/,
        );
        expect(result.items.map((listing) => listing.id)).toEqual(['1', '3']);
        expect(result.items.every((listing) => listing.status === 'ENDED')).toBe(true);
        expect(result.total).toBe(2);
      });

      it('should match the SKU of the listing and the SKU of a variation exactly', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({
          data: sellerList(
            [
              item({ id: 1, title: 'Chair', extra: '<SKU>AB-12</SKU>' }),
              item({ id: 2, title: 'Table', extra: variation('AB-12', '9', '2', '0') }),
              item({ id: 3, title: 'Desk', extra: '<SKU>ab-12</SKU>' }),
            ],
            3,
          ),
        });

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 1,
          pageSize: 25,
          q: 'AB-12',
        });

        // Then
        expect(result.items.map((listing) => listing.id)).toEqual(['1', '2']);
        expect(result.items.map((listing) => listing.variations.map((v) => v.sku))).toEqual([
          [],
          ['AB-12'],
        ]);
      });

      it('should paginate the matches itself and count them all in total', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({
          data: sellerList(
            [1, 2, 3].map((id) => item({ id, title: `Lamp ${id}` })),
            3,
          ),
        });

        // When
        const result = await gateway.listEndedListings(ACCOUNT_ID, {
          endedSince: ENDED_SINCE,
          page: 2,
          pageSize: 2,
          q: 'lamp',
        });

        // Then
        expect(result.items.map((listing) => listing.id)).toEqual(['3']);
        expect(result.total).toBe(3);
      });

      it('should reject with EBAY_RATE_LIMIT when page 2 answers the Trading quota error 518', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        const quota = `<?xml version="1.0" encoding="UTF-8"?><GetSellerListResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>518</ErrorCode><SeverityCode>Error</SeverityCode></Errors></GetSellerListResponse>`;
        request.post.mockImplementation(async (_url: string, body: string) => ({
          data: pageOf(body) === 1 ? sellerList([item()], 150, 2) : quota,
        }));

        // When
        const error = await rejectionOf(
          gateway.listEndedListings(ACCOUNT_ID, {
            endedSince: ENDED_SINCE,
            page: 1,
            pageSize: 25,
            q: 'lamp',
          }),
        );

        // Then
        expect(error.code).toBe('EBAY_RATE_LIMIT');
      });

      it('should reject a search over 1000 ended listings with LISTING_SEARCH_TOO_LARGE after a single call', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({ data: sellerList([item()], 1001, 11) });

        // When
        const error = await rejectionOf(
          gateway.listEndedListings(ACCOUNT_ID, {
            endedSince: ENDED_SINCE,
            page: 1,
            pageSize: 25,
            q: 'lamp',
          }),
        );

        // Then
        expect(error.code).toBe('LISTING_SEARCH_TOO_LARGE');
        expect(error.details).toEqual({ limit: 1000 });
        expect(error.message).toContain('endedSince');
        expect(request.post).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('listing quantity fallbacks', () => {
    const FR_ACCOUNT: Account = {
      ...ACCOUNT,
      marketplaceId: 'EBAY_FR',
      scopes: ['scope/a', INVENTORY_READ_SCOPE],
    };
    const ID = '110553212345';

    const selling =
      '<SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>4</QuantitySold></SellingStatus>';
    const noQuantityItem = (extra: string) =>
      `<Item><ItemID>${ID}</ItemID><Title>Vintage lamp</Title>${extra}${selling}</Item>`;
    const variationsWithoutQuantity = `<Variations><Variation><SKU>A</SKU><StartPrice currencyID="EUR">9.00</StartPrice><Quantity>2</Quantity><SellingStatus><QuantitySold>0</QuantitySold></SellingStatus></Variation><Variation><SKU>B</SKU><StartPrice currencyID="EUR">9.00</StartPrice><SellingStatus><QuantitySold>0</QuantitySold></SellingStatus></Variation></Variations>`;

    const activeList = (item: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><ActiveList><ItemArray>${item}</ItemArray><PaginationResult><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>`;
    const sellerList = (item: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetSellerListResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><ItemArray>${item}</ItemArray><PaginationResult><TotalNumberOfEntries>1</TotalNumberOfEntries><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult></GetSellerListResponse>`;

    it.each([
      ['without q', undefined],
      ['with q', 'lamp'],
    ])(
      'should use QuantityAvailable when a simple active listing has no Quantity (%s)',
      async (_label, q) => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({
          data: activeList(noQuantityItem('<QuantityAvailable>7</QuantityAvailable>')),
        });

        // When
        const { items } = await gateway.listActiveListings(ACCOUNT_ID, {
          page: 1,
          pageSize: 25,
          q,
        });

        // Then
        expect(items[0]).toMatchObject({ quantityAvailable: 7, quantitySold: 4 });
      },
    );

    it('should read quantitySold 0 when the item has no QuantitySold at all', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({
        data: activeList(
          `<Item><ItemID>${ID}</ItemID><Title>Vintage lamp</Title><QuantityAvailable>7</QuantityAvailable><SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice></SellingStatus></Item>`,
        ),
      });

      // When
      const { items } = await gateway.listActiveListings(ACCOUNT_ID, { page: 1, pageSize: 25 });

      // Then
      expect(items[0]).toMatchObject({ quantityAvailable: 7, quantitySold: 0 });
    });

    it('should name the item and the quantity when a simple listing has neither Quantity nor QuantityAvailable', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({ data: activeList(noQuantityItem('')) });

      // When
      const error = await rejectionOf(
        gateway.listActiveListings(ACCOUNT_ID, { page: 1, pageSize: 25 }),
      );

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).toContain(ID);
      expect(error.message).toContain('quantity');
    });

    it('should name the item and the variation when a variation has no Quantity', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({
        data: activeList(noQuantityItem(`<Quantity>5</Quantity>${variationsWithoutQuantity}`)),
      });

      // When
      const error = await rejectionOf(
        gateway.listActiveListings(ACCOUNT_ID, { page: 1, pageSize: 25 }),
      );

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).toContain(ID);
      expect(error.message).toContain('variation');
    });

    it('should name the item and the quantity for an ended listing without any quantity', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({ data: sellerList(noQuantityItem('')) });

      // When
      const error = await rejectionOf(
        gateway.listEndedListings(ACCOUNT_ID, { endedSince: ENDED_SINCE, page: 1, pageSize: 25 }),
      );

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).toContain(ID);
      expect(error.message).toContain('quantity');
    });
  });

  describe('XML entity limits of the parser', () => {
    const FR_ACCOUNT: Account = {
      ...ACCOUNT,
      marketplaceId: 'EBAY_FR',
      scopes: ['scope/a', INVENTORY_READ_SCOPE],
    };
    const HUGE_ESCAPED = '&lt;p&gt;x&amp;y&lt;/p&gt;'.repeat(3000);
    const TOO_MANY_ENTITIES = '&amp;'.repeat(10_001);

    const endedItem = (id: number, title: string, extra = '') =>
      `<Item><ItemID>${id}</ItemID><Title>${title}</Title><Quantity>3</Quantity><Description>${HUGE_ESCAPED}</Description>${extra}<SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold></SellingStatus></Item>`;

    const sellerList = (items: string[]) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetSellerListResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><ItemArray>${items.join('')}</ItemArray><PaginationResult><TotalNumberOfEntries>${items.length}</TotalNumberOfEntries><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult></GetSellerListResponse>`;

    describe('listEndedListings', () => {
      it.each([
        ['without q', undefined],
        ['with q', 'lamp'],
      ])(
        'should map the listings whose descriptions hold over 10000 entities (%s)',
        async (_label, q) => {
          // Given
          const { gateway, request } = setup({ found: FR_ACCOUNT });
          request.post.mockResolvedValue({
            data: sellerList([endedItem(1, 'Lamp &amp; shade'), endedItem(2, 'Desk lamp')]),
          });

          // When
          const result = await gateway.listEndedListings(ACCOUNT_ID, {
            endedSince: ENDED_SINCE,
            page: 1,
            pageSize: 25,
            q,
          });

          // Then
          expect(result.total).toBe(2);
          expect(result.items.map((listing) => listing.title)).toEqual([
            'Lamp & shade',
            'Desk lamp',
          ]);
          expect(JSON.stringify(result)).not.toContain('x&amp;y');
        },
      );

      it('should reject an answer the parser cannot read with EBAY_API_ERROR', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({ data: sellerList([endedItem(1, TOO_MANY_ENTITIES)]) });

        // When
        const error = await rejectionOf(
          gateway.listEndedListings(ACCOUNT_ID, { endedSince: ENDED_SINCE, page: 1, pageSize: 25 }),
        );

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });
    });

    describe('listActiveListings', () => {
      it('should reject an answer the parser cannot read with EBAY_API_ERROR', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.post.mockResolvedValue({
          data: `<?xml version="1.0" encoding="UTF-8"?><GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><ActiveList><ItemArray><Item><ItemID>1</ItemID><Title>Lamp</Title><SubTitle>${TOO_MANY_ENTITIES}</SubTitle><Quantity>3</Quantity><SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice></SellingStatus></Item></ItemArray><PaginationResult><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult></ActiveList></GetMyeBaySellingResponse>`,
        });

        // When
        const error = await rejectionOf(
          gateway.listActiveListings(ACCOUNT_ID, { page: 1, pageSize: 25 }),
        );

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });
    });

    describe('getListing', () => {
      it('should read a listing whose description holds over 10000 entities', async () => {
        // Given
        const { gateway, request } = setup({ found: FR_ACCOUNT });
        request.get.mockResolvedValue({ data: EBAY_USER });
        request.post.mockResolvedValue({
          data: `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Item><ItemID>110553212345</ItemID><Title>Lamp &amp; shade</Title><Quantity>3</Quantity><Description>${HUGE_ESCAPED}</Description><Seller><UserID>seller_shop</UserID></Seller><SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold><ListingStatus>Active</ListingStatus></SellingStatus></Item></GetItemResponse>`,
        });

        // When
        const listing = await gateway.getListing(ACCOUNT_ID, '110553212345');

        // Then
        expect(listing.title).toBe('Lamp & shade');
        expect(JSON.stringify(listing)).not.toContain('x&amp;y');
      });
    });
  });

  describe('getListing', () => {
    const FR_ACCOUNT: Account = {
      ...ACCOUNT,
      marketplaceId: 'EBAY_FR',
      scopes: ['scope/a', INVENTORY_READ_SCOPE],
    };
    const ITEM_ID = '110553212345';

    const getItemResponse = ({
      seller = 'seller_shop',
      quantity = '3',
      sold = '<QuantitySold>1</QuantitySold>',
      status = 'Active',
      image = pictureDetails({ pictures: [LAMP] }),
      title = 'Vintage lamp',
      extra = '',
    } = {}) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Item><ItemID>${ITEM_ID}</ItemID><Title>${title}</Title>${extra}<Quantity>${quantity}</Quantity><Seller><UserID>${seller}</UserID></Seller><SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice>${sold}<ListingStatus>${status}</ListingStatus></SellingStatus><ListingDetails><ViewItemURL>https://www.ebay.fr/itm/${ITEM_ID}</ViewItemURL></ListingDetails>${image}</Item></GetItemResponse>`;

    const failureResponse = (code: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><LongMessage>secret-ebay-long-message</LongMessage><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors></GetItemResponse>`;

    const setupWith = (xml: string, account: Account = FR_ACCOUNT) => {
      const ctx = setup({ found: account });
      ctx.request.post.mockResolvedValue({ data: xml });
      ctx.request.get.mockResolvedValue({ data: EBAY_USER });
      return ctx;
    };

    const visibleText = (error: AppError) =>
      JSON.stringify({ message: error.message, details: error.details });

    describe('request sent to eBay', () => {
      it('should call Trading GetItem with the item id and the EBAY_FR site id', async () => {
        // Given
        const { gateway, request } = setupWith(getItemResponse());

        // When
        await gateway.getListing(ACCOUNT_ID, ITEM_ID);

        // Then
        const [url, body, options] = request.post.mock.calls[0];
        expect(url).toBe('https://api.sandbox.ebay.com/ws/api.dll');
        expect(body).toMatch(new RegExp(`<ItemID>\\s*${ITEM_ID}\\s*</ItemID>`));
        expect(options.headers['X-EBAY-API-CALL-NAME']).toBe('GetItem');
        expect(options.headers['X-EBAY-API-SITEID']).toBe(71);
      });

      it('should fail with INTERNAL_ERROR, without calling eBay, when the marketplace has no site id', async () => {
        // Given
        const { gateway, request } = setupWith(getItemResponse(), {
          ...ACCOUNT,
          scopes: ['scope/a', INVENTORY_READ_SCOPE],
        });

        // When
        const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

        // Then
        expect(error.code).toBe('INTERNAL_ERROR');
        expect(request.post).not.toHaveBeenCalled();
        expect(request.get).not.toHaveBeenCalled();
      });
    });

    describe('response mapping', () => {
      it.each([
        ['the SKU of the item', '<SKU>LAMP-1</SKU>', 'LAMP-1'],
        ['null without SKU', '', null],
        ['null for an empty SKU', '<SKU></SKU>', null],
      ])('should map sku to %s', async (_label, extra, expected) => {
        // Given
        const { gateway } = setupWith(getItemResponse({ extra }));

        // When
        const found = await gateway.getListing(ACCOUNT_ID, ITEM_ID);

        // Then
        expect(found.sku).toBe(expected);
      });

      it.each([
        ['null without item SKU', '', null],
        ['the SKU of the item', '<SKU>PARENT</SKU>', 'PARENT'],
      ])(
        'should map the listing sku to %s on a variation listing, variation SKUs kept',
        async (_label, extra, expected) => {
          // Given
          const variations = `<Variations><Variation><SKU>VAR-1</SKU><StartPrice currencyID="EUR">9.00</StartPrice><Quantity>2</Quantity><SellingStatus><QuantitySold>0</QuantitySold></SellingStatus></Variation></Variations>`;
          const { gateway } = setupWith(getItemResponse({ extra: extra + variations }));

          // When
          const found = await gateway.getListing(ACCOUNT_ID, ITEM_ID);

          // Then
          expect(found.sku).toBe(expected);
          expect(found.variations.map((variation) => variation.sku)).toEqual(['VAR-1']);
        },
      );

      it('should compute the quantity as Quantity minus QuantitySold', async () => {
        // Given
        const { gateway } = setupWith(
          getItemResponse({ quantity: '5', sold: '<QuantitySold>2</QuantitySold>' }),
        );

        // When
        const found = await gateway.getListing(ACCOUNT_ID, ITEM_ID);

        // Then
        expect(found).toMatchObject({ quantityAvailable: 3, quantitySold: 2 });
      });

      it('should reject a QuantitySold above Quantity with EBAY_API_ERROR, never a negative quantity', async () => {
        // Given
        const { gateway } = setupWith(
          getItemResponse({ quantity: '1', sold: '<QuantitySold>2</QuantitySold>' }),
        );

        // When
        const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });

      it('should use quantitySold 0, the full quantity and imageUrl null when eBay omits them', async () => {
        // Given
        const { gateway } = setupWith(getItemResponse({ sold: '', image: '' }));

        // When
        const found = await gateway.getListing(ACCOUNT_ID, ITEM_ID);

        // Then
        expect(found).toMatchObject({ quantityAvailable: 3, quantitySold: 0, imageUrl: null });
      });

      it.each(PICTURE_CASES)('should use %s as imageUrl', async (_label, image, expected) => {
        // Given
        const { gateway } = setupWith(getItemResponse({ image }));

        // When
        const found = await gateway.getListing(ACCOUNT_ID, ITEM_ID);

        // Then
        expect(found.imageUrl).toBe(expected);
      });

      it.each(['Ended', 'Completed'])('should map the eBay status %s to ENDED', async (status) => {
        // Given
        const { gateway } = setupWith(getItemResponse({ status }));

        // When
        const found = await gateway.getListing(ACCOUNT_ID, ITEM_ID);

        // Then
        expect(found.status).toBe('ENDED');
      });

      it('should reject an unknown listing status with EBAY_API_ERROR', async () => {
        // Given
        const { gateway } = setupWith(getItemResponse({ status: 'Custom' }));

        // When
        const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });

      it('should reject a missing listing status with EBAY_API_ERROR', async () => {
        // Given
        const xml = getItemResponse().replace(/<ListingStatus>.*?<\/ListingStatus>/, '');
        const { gateway } = setupWith(xml);

        // When
        const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });

      it.each([
        ['Title', (xml: string) => xml.replace(/<Title>.*?<\/Title>/, '')],
        ['ItemID', (xml: string) => xml.replace(/<ItemID>.*?<\/ItemID>/, '')],
        ['CurrentPrice', (xml: string) => xml.replace(/<CurrentPrice.*?<\/CurrentPrice>/, '')],
        ['currencyID', (xml: string) => xml.replace(' currencyID="EUR"', '')],
        ['Quantity', (xml: string) => xml.replace(/<Quantity>.*?<\/Quantity>/, '')],
        ['a non-numeric Quantity', () => getItemResponse({ quantity: 'abc' })],
        ['a negative Quantity', () => getItemResponse({ quantity: '-1' })],
        [
          'a non-numeric QuantitySold',
          () => getItemResponse({ sold: '<QuantitySold>abc</QuantitySold>' }),
        ],
      ])(
        'should reject the listing with EBAY_API_ERROR when it has %s missing or invalid',
        async (_label, break_) => {
          // Given
          const { gateway } = setupWith(break_(getItemResponse()));

          // When
          const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

          // Then
          expect(error).toBeInstanceOf(AppError);
          expect(error.code).toBe('EBAY_API_ERROR');
        },
      );
    });

    describe('content of the detail (getListingContent)', () => {
      const content = (extra = '') => getItemResponse({ extra });

      it('should send IncludeItemSpecifics true, and no compatibility option by default', async () => {
        // Given
        const { gateway, request } = setupWith(content());

        // When
        await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, { includeCompatibilities: false });

        // Then
        const [, body, options] = request.post.mock.calls[0];
        expect(options.headers['X-EBAY-API-CALL-NAME']).toBe('GetItem');
        expect(body).toMatch(/<IncludeItemSpecifics>\s*true\s*<\/IncludeItemSpecifics>/);
        expect(body).not.toContain('IncludeItemCompatibilityList');
      });

      it('should send IncludeItemCompatibilityList true when the compatibilities are asked', async () => {
        // Given
        const { gateway, request } = setupWith(content());

        // When
        await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, { includeCompatibilities: true });

        // Then
        const [, body] = request.post.mock.calls[0];
        expect(body).toMatch(
          /<IncludeItemCompatibilityList>\s*true\s*<\/IncludeItemCompatibilityList>/,
        );
        expect(body).toMatch(/<IncludeItemSpecifics>\s*true\s*<\/IncludeItemSpecifics>/);
      });

      it('should not send the content options on the plain getListing read', async () => {
        // Given
        const { gateway, request } = setupWith(content());

        // When
        await gateway.getListing(ACCOUNT_ID, ITEM_ID);

        // Then
        const [, body] = request.post.mock.calls[0];
        expect(body).not.toContain('IncludeItemSpecifics');
        expect(body).not.toContain('IncludeItemCompatibilityList');
        expect(body).not.toContain('DetailLevel');
      });

      it.each([
        ['without the compatibilities', false],
        ['with the compatibilities', true],
      ])(
        'should send DetailLevel ItemReturnDescription %s',
        async (_label, includeCompatibilities) => {
          // Given
          const { gateway, request } = setupWith(content());

          // When
          await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, { includeCompatibilities });

          // Then
          const [, body] = request.post.mock.calls[0];
          expect(body).toMatch(/<DetailLevel>\s*ItemReturnDescription\s*<\/DetailLevel>/);
        },
      );

      it('should keep the Listing fields next to the content and omit compatibilities by default', async () => {
        // Given
        const { gateway } = setupWith(content());

        // When
        const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
          includeCompatibilities: false,
        });

        // Then
        expect(found).toMatchObject({ id: ITEM_ID, title: 'Vintage lamp', variations: [] });
        expect(found).not.toHaveProperty('compatibilities');
      });

      describe('description', () => {
        it.each([
          [
            'the five XML entities and the numeric references, once',
            '&lt;p class=&quot;a&quot;&gt;Caf&#233; &#xE9; it&apos;s &amp;amp; &amp;nbsp;&lt;/p&gt;',
            '<p class="a">Café é it\'s &amp; &nbsp;</p>',
          ],
          ['the CDATA envelope', '<![CDATA[<p>Hello</p>]]>', '<p>Hello</p>'],
        ])('should decode %s', async (_label, raw, expected) => {
          // Given
          const { gateway } = setupWith(content(`<Description>${raw}</Description>`));

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.description).toBe(expected);
        });

        it('should leave an invalid reference to NUL literal', async () => {
          // Given
          const { gateway } = setupWith(content('<Description>a&#0;b&#x0;c</Description>'));

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.description).toBe('a&#0;b&#x0;c');
        });

        it.each([
          ['absent', ''],
          ['empty', '<Description></Description>'],
        ])('should be null when it is %s', async (_label, extra) => {
          // Given
          const { gateway } = setupWith(content(extra));

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.description).toBeNull();
        });

        it('should never take the ReturnPolicy description for the listing one', async () => {
          // Given
          const { gateway } = setupWith(
            content('<ReturnPolicy><Description>return-policy-text</Description></ReturnPolicy>'),
          );

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.description).toBeNull();
        });

        it('should read the Item description when the ReturnPolicy has one too', async () => {
          // Given
          const { gateway } = setupWith(
            content(
              '<ReturnPolicy><Description>return-policy-text</Description></ReturnPolicy><Description>item-text</Description>',
            ),
          );

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.description).toBe('item-text');
        });

        it('should be read whole when it holds over 10000 entities', async () => {
          // Given
          const huge = '&lt;p&gt;x&amp;y&lt;/p&gt;'.repeat(3000);
          const { gateway } = setupWith(content(`<Description>${huge}</Description>`));

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.description).toBe('<p>x&y</p>'.repeat(3000));
        });
      });

      describe('entities', () => {
        it('should never expand an entity declared in a DTD', async () => {
          // Given
          const dtd = '<!DOCTYPE GetItemResponse [<!ENTITY x "expanded-secret">]>';
          const xml = getItemResponse({
            title: 'Lamp &x;',
            extra: '<Description>&x;</Description>',
          }).replace('?><GetItemResponse', `?>${dtd}<GetItemResponse`);
          const { gateway } = setupWith(xml);

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(JSON.stringify(found)).not.toContain('expanded-secret');
        });

        it('should keep a numeric reference literal in the Title, as the list does', async () => {
          // Given
          const { gateway } = setupWith(getItemResponse({ title: 'Caf&#233; &#xE9; &amp; co' }));

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.title).toBe('Caf&#233; &#xE9; & co');
        });

        it('should keep a numeric reference literal in the SKU of a variation', async () => {
          // Given
          const variations =
            '<Variations><Variation><SKU>A&#233;&amp;B</SKU><StartPrice currencyID="EUR">9.00</StartPrice><Quantity>2</Quantity><SellingStatus><QuantitySold>0</QuantitySold></SellingStatus></Variation></Variations>';
          const { gateway } = setupWith(getItemResponse({ extra: variations }));

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.variations.map((variation) => variation.sku)).toEqual(['A&#233;&B']);
        });

        it('should decode a field other than the description once', async () => {
          // Given
          const { gateway } = setupWith(getItemResponse({ title: 'Lamp &amp;amp; shade' }));

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: false,
          });

          // Then
          expect(found.title).toBe('Lamp &amp; shade');
        });
      });

      describe('specifics', () => {
        const specificsOf = async (extra: string) => {
          const { gateway } = setupWith(content(extra));
          return gateway.getListingContent(ACCOUNT_ID, ITEM_ID, { includeCompatibilities: false });
        };

        it('should be empty when eBay sends none', async () => {
          // When
          const found = await specificsOf('');

          // Then
          expect(found.specifics).toEqual([]);
        });

        it('should map a single NameValueList, given as an object', async () => {
          // When
          const found = await specificsOf(
            '<ItemSpecifics><NameValueList><Name>Brand</Name><Value>Acme</Value><Source>ItemSpecific</Source></NameValueList></ItemSpecifics>',
          );

          // Then
          expect(found.specifics).toEqual([{ name: 'Brand', values: ['Acme'] }]);
        });

        it('should map several NameValueList in order, a repeated Value giving several values', async () => {
          // When
          const found = await specificsOf(
            '<ItemSpecifics><NameValueList><Name>Brand</Name><Value>Acme</Value></NameValueList><NameValueList><Name>Color</Name><Value>Red</Value><Value>Blue</Value></NameValueList></ItemSpecifics>',
          );

          // Then
          expect(found.specifics).toEqual([
            { name: 'Brand', values: ['Acme'] },
            { name: 'Color', values: ['Red', 'Blue'] },
          ]);
        });

        it('should never expose the Source', async () => {
          // When
          const found = await specificsOf(
            '<ItemSpecifics><NameValueList><Name>Brand</Name><Value>Acme</Value><Source>secret-source</Source></NameValueList></ItemSpecifics>',
          );

          // Then
          expect(JSON.stringify(found)).not.toContain('secret-source');
        });

        it('should reject a specific without Name with EBAY_API_ERROR', async () => {
          // Given
          const { gateway } = setupWith(
            content(
              '<ItemSpecifics><NameValueList><Value>Acme</Value></NameValueList></ItemSpecifics>',
            ),
          );

          // When
          const error = await rejectionOf(
            gateway.getListingContent(ACCOUNT_ID, ITEM_ID, { includeCompatibilities: false }),
          );

          // Then
          expect(error.code).toBe('EBAY_API_ERROR');
        });
      });

      describe('compatibilities', () => {
        const compatibilitiesOf = async (extra: string) => {
          const { gateway } = setupWith(content(extra));
          return gateway.getListingContent(ACCOUNT_ID, ITEM_ID, { includeCompatibilities: true });
        };

        it('should be empty when eBay sends none', async () => {
          // When
          const found = await compatibilitiesOf('');

          // Then
          expect(found.compatibilities).toEqual([]);
        });

        it('should map a single Compatibility, given as an object, with its notes', async () => {
          // When
          const found = await compatibilitiesOf(
            '<ItemCompatibilityList><Compatibility><NameValueList><Name>Make</Name><Value>BMW</Value></NameValueList><NameValueList><Name>Year</Name><Value>2010</Value></NameValueList><CompatibilityNotes>Fits all trims</CompatibilityNotes></Compatibility></ItemCompatibilityList>',
          );

          // Then
          expect(found.compatibilities).toEqual([
            { attributes: { Make: 'BMW', Year: '2010' }, notes: 'Fits all trims' },
          ]);
        });

        it('should map several Compatibility in order, joining a repeated Value with ", " and notes null when absent', async () => {
          // When
          const found = await compatibilitiesOf(
            '<ItemCompatibilityList><Compatibility><NameValueList><Name>Trim</Name><Value>A</Value><Value>B</Value></NameValueList></Compatibility><Compatibility><NameValueList><Name>Trim</Name><Value>C</Value></NameValueList></Compatibility></ItemCompatibilityList>',
          );

          // Then
          expect(found.compatibilities).toEqual([
            { attributes: { Trim: 'A, B' }, notes: null },
            { attributes: { Trim: 'C' }, notes: null },
          ]);
        });

        it('should ignore the empty NameValueList that eBay puts first in a Compatibility', async () => {
          // When
          const found = await compatibilitiesOf(
            '<ItemCompatibilityList><Compatibility><NameValueList/><NameValueList><Name>Make</Name><Value>BMW</Value></NameValueList><NameValueList><Name>Year</Name><Value>2010</Value></NameValueList></Compatibility></ItemCompatibilityList>',
          );

          // Then
          expect(found.compatibilities).toEqual([
            { attributes: { Make: 'BMW', Year: '2010' }, notes: null },
          ]);
        });

        it('should read a list of 3000 compatibilities with escaped names, without a cap', async () => {
          // Given
          const entry =
            '<Compatibility><NameValueList><Name>Make &amp; Model &amp; Trim &amp; Year</Name><Value>R&amp;D</Value></NameValueList></Compatibility>';
          const { gateway } = setupWith(
            content(`<ItemCompatibilityList>${entry.repeat(3000)}</ItemCompatibilityList>`),
          );

          // When
          const found = await gateway.getListingContent(ACCOUNT_ID, ITEM_ID, {
            includeCompatibilities: true,
          });

          // Then
          expect(found.compatibilities).toHaveLength(3000);
          expect(found.compatibilities?.[0]).toEqual({
            attributes: { 'Make & Model & Trim & Year': 'R&D' },
            notes: null,
          });
        });
      });

      it("should refuse another seller's listing with NOT_FOUND", async () => {
        // Given
        const { gateway } = setupWith(getItemResponse({ seller: 'someone_else' }));

        // When
        const error = await rejectionOf(
          gateway.getListingContent(ACCOUNT_ID, ITEM_ID, { includeCompatibilities: false }),
        );

        // Then
        expect(error.code).toBe('NOT_FOUND');
      });
    });

    describe('ownership', () => {
      it('should compare the seller of the listing with the identity username, ignoring case', async () => {
        // Given
        const { gateway } = setupWith(getItemResponse({ seller: 'SELLER_Shop' }));

        // When
        const found = await gateway.getListing(ACCOUNT_ID, ITEM_ID);

        // Then
        expect(found.id).toBe(ITEM_ID);
      });
    });

    describe('eBay errors', () => {
      it.each(['218050', '518'])(
        'should translate the quota error %s into EBAY_RATE_LIMIT when it is not the first error',
        async (code) => {
          // Given
          const { gateway } = setupWith(
            failureResponse('17').replace(
              '</Errors>',
              `</Errors><Errors><ShortMessage>quota</ShortMessage><ErrorCode>${code}</ErrorCode></Errors>`,
            ),
          );

          // When
          const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

          // Then
          expect(error.code).toBe('EBAY_RATE_LIMIT');
        },
      );

      it('should translate another Ack Failure into EBAY_REQUEST_REJECTED without the eBay message', async () => {
        // Given
        const { gateway } = setupWith(failureResponse('218'));

        // When
        const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

        // Then
        expect(error.code).toBe('EBAY_REQUEST_REJECTED');
        expect(error.details).toEqual({ ebayErrorCode: 218 });
        expect(visibleText(error)).not.toContain('secret-ebay');
      });

      it.each(['218050', '518'])(
        'should translate the Trading quota error %s (HTTP 200) into EBAY_RATE_LIMIT',
        async (code) => {
          // Given
          const { gateway } = setupWith(failureResponse(code));

          // When
          const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

          // Then
          expect(error.code).toBe('EBAY_RATE_LIMIT');
          expect(visibleText(error)).not.toContain('secret-ebay');
        },
      );
    });
  });

  describe('getListing (401 from eBay)', () => {
    const FR_ACCOUNT: Account = {
      ...ACCOUNT,
      marketplaceId: 'EBAY_FR',
      scopes: ['scope/a', INVENTORY_READ_SCOPE],
    };
    const ITEM_ID = '110553212345';
    const item = `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Item><ItemID>${ITEM_ID}</ItemID><Title>Vintage lamp</Title><Quantity>3</Quantity><Seller><UserID>seller_shop</UserID></Seller><SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold><ListingStatus>Active</ListingStatus></SellingStatus><ListingDetails><ViewItemURL>https://www.ebay.fr/itm/${ITEM_ID}</ViewItemURL></ListingDetails></Item></GetItemResponse>`;
    const refreshResponse = {
      data: { access_token: 'new-access-token', expires_in: 7200, token_type: 'User Access Token' },
    };

    it('should refresh once, replay the call with the new token and return the listing when eBay refuses the token (Ack Failure)', async () => {
      // Given
      const { gateway, request, tokenStore } = setup({ found: FR_ACCOUNT });
      request.post
        .mockResolvedValueOnce({ data: tokenRefusedResponse('GetItemResponse') })
        .mockResolvedValueOnce({ data: item });
      request.get.mockResolvedValue({ data: EBAY_USER });
      request.postForm.mockResolvedValue(refreshResponse);

      // When
      const found = await gateway.getListing(ACCOUNT_ID, ITEM_ID);

      // Then
      expect(found.id).toBe(ITEM_ID);
      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(tokenStore.replace).toHaveBeenCalledWith(
        ACCOUNT_ID,
        'access-token',
        expect.objectContaining({ accessToken: 'new-access-token' }),
      );
      expect(request.post).toHaveBeenCalledTimes(2);
      expect(request.post.mock.calls[1][2].headers['X-EBAY-API-IAF-TOKEN']).toBe(
        'new-access-token',
      );
    });

    it('should answer EBAY_AUTH_EXPIRED after two Trading calls and one refresh when eBay refuses the token again (Ack Failure)', async () => {
      // Given
      const { gateway, request } = setup({ found: FR_ACCOUNT });
      request.post.mockResolvedValue({ data: tokenRefusedResponse('GetItemResponse') });
      request.postForm.mockResolvedValue(refreshResponse);

      // When
      const error = await rejectionOf(gateway.getListing(ACCOUNT_ID, ITEM_ID));

      // Then
      expect(error.code).toBe('EBAY_AUTH_EXPIRED');
      expect(request.post).toHaveBeenCalledTimes(2);
      expect(request.postForm).toHaveBeenCalledTimes(1);
    });
  });

  describe('listOrders', () => {
    const ORDERS_ACCOUNT: Account = { ...ACCOUNT, scopes: ['scope/a', FULFILLMENT_SCOPE] };
    const QUERY: OrderQuery = { page: 1, pageSize: 25 };
    const ordersSetup = () => setup({ found: ORDERS_ACCOUNT });

    const ebayOrder = (overrides: Record<string, unknown> = {}) => ({
      orderId: '27-12345-67890',
      sellerId: 'seller_shop',
      creationDate: '2026-11-02T10:15:30.000Z',
      orderFulfillmentStatus: 'NOT_STARTED',
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      buyer: {
        username: 'buyer_one',
        buyerRegistrationAddress: {
          fullName: 'Jean Dupont',
          email: 'jean.dupont@example.com',
          primaryPhone: { phoneNumber: '0601020304' },
          contactAddress: { addressLine1: '12 rue des Lilas', city: 'Paris', postalCode: '75011' },
        },
      },
      pricingSummary: { total: { value: '25.00', currency: 'EUR' } },
      lineItems: [
        {
          legacyItemId: '110553212345',
          title: 'Vintage lamp',
          sku: 'LAMP-1',
          quantity: 2,
          lineItemCost: { value: '10.50', currency: 'EUR' },
        },
        {
          legacyItemId: '110553212346',
          title: 'Lamp shade',
          quantity: 1,
          lineItemCost: { value: '4.00', currency: 'EUR' },
        },
      ],
      fulfillmentStartInstructions: [
        {
          shippingStep: {
            shipTo: {
              fullName: 'Marie Martin',
              contactAddress: { addressLine1: '3 avenue Foch', city: 'Lyon', postalCode: '69006' },
            },
          },
        },
      ],
      ...overrides,
    });

    const ebayAnswers = (request: ReturnType<typeof fakeRequest>, orders: unknown[], total = 2) =>
      request.get.mockImplementation(async (url: string) => ({
        data: url.includes('/commerce/identity/')
          ? { userId: 'ebay-user-1', username: 'seller_shop' }
          : { orders, total },
      }));

    describe('request sent to eBay', () => {
      it('should call getOrders on the fulfillment API with the account access token', async () => {
        // Given
        const { gateway, request } = ordersSetup();
        ebayAnswers(request, []);

        // When
        await gateway.listOrders(ACCOUNT_ID, QUERY);

        // Then
        const [url, options] = request.get.mock.calls[0];
        expect(url).toBe('https://api.sandbox.ebay.com/sell/fulfillment/v1/order');
        expect(options.headers.Authorization).toBe('Bearer access-token');
      });

      it.each([
        ['no filter', {}, undefined],
        [
          'both',
          { status: 'shipped', since: '2026-11-01T00:00:00Z' },
          'creationdate:[2026-11-01T00:00:00.000Z..],orderfulfillmentstatus:{FULFILLED|IN_PROGRESS}',
        ],
      ] as const)('should send the eBay filter for %s', async (_label, query, filter) => {
        // Given
        const { gateway, request } = ordersSetup();
        ebayAnswers(request, []);

        // When
        await gateway.listOrders(ACCOUNT_ID, { ...QUERY, ...query });

        // Then
        expect(request.get.mock.calls[0][1].params.filter).toBe(filter);
      });
    });

    describe('response mapping', () => {
      it('should map the orders to the Order format, amounts kept as eBay strings', async () => {
        // Given
        const { gateway, request } = ordersSetup();
        ebayAnswers(request, [ebayOrder()], 12);

        // When
        const page = await gateway.listOrders(ACCOUNT_ID, QUERY);

        // Then
        expect(page).toEqual({
          total: 12,
          items: [
            {
              id: '27-12345-67890',
              createdAt: '2026-11-02T10:15:30.000Z',
              status: 'TO_SHIP',
              paymentStatus: 'PAID',
              buyer: { username: 'buyer_one' },
              total: { amount: '25.00', currency: 'EUR' },
              items: [
                {
                  listingId: '110553212345',
                  title: 'Vintage lamp',
                  sku: 'LAMP-1',
                  quantity: 2,
                  lineTotal: { amount: '10.50', currency: 'EUR' },
                },
                {
                  listingId: '110553212346',
                  title: 'Lamp shade',
                  sku: null,
                  quantity: 1,
                  lineTotal: { amount: '4.00', currency: 'EUR' },
                },
              ],
            },
          ],
        });
      });

      it.each(['PENDING', 'FAILED', 'PARTIALLY_REFUNDED', 'FULLY_REFUNDED'])(
        'should copy the eBay payment status %s as is',
        async (paymentStatus) => {
          // Given
          const { gateway, request } = ordersSetup();
          ebayAnswers(request, [ebayOrder({ orderPaymentStatus: paymentStatus })], 1);

          // When
          const page = await gateway.listOrders(ACCOUNT_ID, QUERY);

          // Then
          expect(page.items[0].paymentStatus).toBe(paymentStatus);
        },
      );

      it.each([
        ['NOT_STARTED', 'NONE_REQUESTED', 'TO_SHIP'],
        ['IN_PROGRESS', 'NONE_REQUESTED', 'PARTIALLY_SHIPPED'],
        ['FULFILLED', 'NONE_REQUESTED', 'SHIPPED'],
        ['NOT_STARTED', 'CANCELED', 'CANCELLED'],
        ['FULFILLED', 'CANCELED', 'CANCELLED'],
      ])(
        'should map fulfillment %s with cancel state %s to %s',
        async (fulfillment, cancelState, expected) => {
          // Given
          const { gateway, request } = ordersSetup();
          ebayAnswers(
            request,
            [ebayOrder({ orderFulfillmentStatus: fulfillment, cancelStatus: { cancelState } })],
            1,
          );

          // When
          const page = await gateway.listOrders(ACCOUNT_ID, QUERY);

          // Then
          expect(page.items[0].status).toBe(expected);
        },
      );

      it.each([
        ['creationDate', { creationDate: undefined }],
        ['an invalid creationDate', { creationDate: 'not-a-date' }],
        ['buyer.username', { buyer: { username: '' } }],
        ['pricingSummary.total.value', { pricingSummary: { total: { currency: 'EUR' } } }],
        ['pricingSummary.total.currency', { pricingSummary: { total: { value: '1.00' } } }],
        ['orderFulfillmentStatus', { orderFulfillmentStatus: undefined }],
        ['an unknown orderFulfillmentStatus', { orderFulfillmentStatus: 'WHATEVER' }],
        ['orderPaymentStatus', { orderPaymentStatus: undefined }],
        ['an unknown orderPaymentStatus', { orderPaymentStatus: 'WHATEVER' }],
      ])('should answer EBAY_API_ERROR when an order has %s', async (_label, overrides) => {
        // Given
        const { gateway, request } = ordersSetup();
        ebayAnswers(request, [ebayOrder(overrides)], 1);

        // When
        const error = await rejectionOf(gateway.listOrders(ACCOUNT_ID, QUERY));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });

      it.each([
        ['legacyItemId', { legacyItemId: undefined }],
        ['title', { title: '' }],
        ['quantity', { quantity: undefined }],
        ['a non-integer quantity', { quantity: '2' }],
        ['lineItemCost.value', { lineItemCost: { currency: 'EUR' } }],
        ['lineItemCost.currency', { lineItemCost: { value: '1.00' } }],
      ])('should answer EBAY_API_ERROR when a line item has no valid %s', async (_label, item) => {
        // Given
        const { gateway, request } = ordersSetup();
        const [line] = ebayOrder().lineItems;
        ebayAnswers(request, [ebayOrder({ lineItems: [{ ...line, ...item }] })], 1);

        // When
        const error = await rejectionOf(gateway.listOrders(ACCOUNT_ID, QUERY));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });

      it('should answer EBAY_API_ERROR when eBay sends no total', async () => {
        // Given
        const { gateway, request } = ordersSetup();
        request.get.mockResolvedValue({ data: { orders: [ebayOrder()] } });

        // When
        const error = await rejectionOf(gateway.listOrders(ACCOUNT_ID, QUERY));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });

      it.each([
        ['absent', undefined],
        ['empty', []],
      ])('should answer EBAY_API_ERROR when the line items are %s', async (_label, lineItems) => {
        // Given
        const { gateway, request } = ordersSetup();
        ebayAnswers(request, [ebayOrder({ lineItems })], 1);

        // When
        const error = await rejectionOf(gateway.listOrders(ACCOUNT_ID, QUERY));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });

      it('should answer EBAY_API_ERROR when an order has no id', async () => {
        // Given
        const { gateway, request } = ordersSetup();
        ebayAnswers(request, [ebayOrder({ orderId: undefined })], 1);

        // When
        const error = await rejectionOf(gateway.listOrders(ACCOUNT_ID, QUERY));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });
    });
  });

  describe('onWritten of the writes', () => {
    const WRITE_ACCOUNT: Account = {
      ...ACCOUNT,
      marketplaceId: 'EBAY_FR',
      scopes: ['scope/a', FULFILLMENT_SCOPE, INVENTORY_READ_SCOPE, INVENTORY_WRITE_SCOPE],
    };
    const ITEM_ID = '110553212345';
    const ORDER_ID = '27-12345-67890';
    const SHIPMENT = {
      carrier: 'COLISSIMO',
      trackingNumber: '6A123',
      shippedAt: '2026-12-09T10:00:00.000Z',
    };
    const REVISION = { price: '15.00' };

    const ebayOrder = (status: string) => ({
      orderId: ORDER_ID,
      sellerId: 'seller_shop',
      creationDate: '2026-11-02T10:15:30.000Z',
      orderFulfillmentStatus: status,
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      buyer: { username: 'buyer_one' },
      pricingSummary: { total: { value: '10.50', currency: 'EUR' } },
      lineItems: [
        {
          lineItemId: '1',
          legacyItemId: ITEM_ID,
          title: 'Vintage lamp',
          quantity: 1,
          lineItemFulfillmentStatus: status === 'NOT_STARTED' ? 'NOT_STARTED' : 'FULFILLED',
          lineItemCost: { value: '10.50', currency: 'EUR' },
        },
      ],
    });

    const getItemXml = (variations = false) =>
      `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Item><ItemID>${ITEM_ID}</ItemID><Title>Vintage lamp</Title><Quantity>3</Quantity><Seller><UserID>seller_shop</UserID></Seller><SellingStatus><CurrentPrice currencyID="EUR">12.50</CurrentPrice><QuantitySold>1</QuantitySold><ListingStatus>Active</ListingStatus></SellingStatus><ListingDetails><ViewItemURL>https://www.ebay.fr/itm/${ITEM_ID}</ViewItemURL></ListingDetails>${variations ? '<Variations><Variation><SKU>TS-0</SKU><StartPrice currencyID="EUR">12.50</StartPrice><Quantity>3</Quantity><SellingStatus><QuantitySold>1</QuantitySold></SellingStatus><VariationSpecifics><NameValueList><Name>Size</Name><Value>S</Value></NameValueList></VariationSpecifics></Variation></Variations>' : ''}</Item></GetItemResponse>`;

    const reviseXml = `<?xml version="1.0" encoding="UTF-8"?><ReviseInventoryStatusResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack></ReviseInventoryStatusResponse>`;
    const reviseFailureXml = (code: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><ReviseInventoryStatusResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors></ReviseInventoryStatusResponse>`;

    const isWrite = (body: unknown) => String(body).includes('ReviseInventoryStatusRequest');

    /** Listing: reads answer `reads` in turn (an Error rejects), the write answers `write`. */
    const listingSetup = (options: { reads: (string | Error)[]; write?: string | Error }) => {
      const ctx = setup({ found: WRITE_ACCOUNT });
      const reads = [...options.reads];
      ctx.request.get.mockResolvedValue({ data: EBAY_USER });
      ctx.request.post.mockImplementation(async (_url: string, body: unknown) => {
        const next = isWrite(body) ? (options.write ?? reviseXml) : reads.shift();
        if (next instanceof Error) throw next;
        return { data: next };
      });
      return ctx;
    };

    /** Order: the order reads answer `orders` in turn, the write answers `write`. */
    const orderSetup = (options: { orders: (unknown | Error)[]; write?: Error }) => {
      const ctx = setup({ found: WRITE_ACCOUNT });
      const orders = [...options.orders];
      ctx.request.get.mockImplementation(async (url: string) => {
        if (url.includes('/commerce/identity/')) return { data: EBAY_USER };
        if (url.includes('shipping_fulfillment')) return { data: { fulfillments: [] } };
        const next = orders.shift();
        if (next instanceof Error) throw next;
        return { data: next };
      });
      ctx.request.post.mockImplementation(async () => {
        if (options.write) throw options.write;
        return { data: {} };
      });
      return ctx;
    };

    describe('shipOrder', () => {
      it('should call onWritten once, after the write and before the re-read', async () => {
        // Given
        const { gateway, request } = orderSetup({
          orders: [ebayOrder('NOT_STARTED'), ebayOrder('FULFILLED')],
        });
        const getsWhenCalled: number[] = [];
        const onWritten = jest.fn(() => {
          getsWhenCalled.push(request.get.mock.calls.length);
        });

        // When
        await gateway.shipOrder(ACCOUNT_ID, ORDER_ID, SHIPMENT, onWritten);

        // Then
        expect(onWritten).toHaveBeenCalledTimes(1);
        expect(request.post).toHaveBeenCalledTimes(1);
        expect(request.get.mock.calls.length).toBeGreaterThan(getsWhenCalled[0]);
      });

      it('should have called onWritten once when the re-read fails', async () => {
        // Given
        const notFound = httpError(404, { errors: [{ errorId: 32100, message: 'nope' }] });
        const { gateway } = orderSetup({ orders: [ebayOrder('NOT_STARTED'), notFound] });
        const onWritten = jest.fn();

        // When
        const error = await rejectionOf(
          gateway.shipOrder(ACCOUNT_ID, ORDER_ID, SHIPMENT, onWritten),
        );

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
        expect(onWritten).toHaveBeenCalledTimes(1);
      });

      it('should not call onWritten when the write fails', async () => {
        // Given
        const { gateway } = orderSetup({
          orders: [ebayOrder('NOT_STARTED')],
          write: httpError(400, { errors: [{ errorId: 1, message: 'nope' }] }),
        });
        const onWritten = jest.fn();

        // When
        await rejectionOf(gateway.shipOrder(ACCOUNT_ID, ORDER_ID, SHIPMENT, onWritten));

        // Then
        expect(onWritten).not.toHaveBeenCalled();
      });

      it('should not call onWritten when the order is not shippable', async () => {
        // Given
        const { gateway, request } = orderSetup({ orders: [ebayOrder('FULFILLED')] });
        const onWritten = jest.fn();

        // When
        const error = await rejectionOf(
          gateway.shipOrder(ACCOUNT_ID, ORDER_ID, SHIPMENT, onWritten),
        );

        // Then
        expect(error.code).toBe('ORDER_NOT_SHIPPABLE');
        expect(request.post).not.toHaveBeenCalled();
        expect(onWritten).not.toHaveBeenCalled();
      });
    });

    describe('reviseListing', () => {
      it('should call onWritten once, after the write and before the re-read', async () => {
        // Given
        const { gateway, request } = listingSetup({ reads: [getItemXml(), getItemXml()] });
        const writesWhenCalled: number[] = [];
        const onWritten = jest.fn(() => {
          writesWhenCalled.push(request.post.mock.calls.length);
        });

        // When
        await gateway.reviseListing(ACCOUNT_ID, ITEM_ID, REVISION, onWritten);

        // Then
        expect(onWritten).toHaveBeenCalledTimes(1);
        // GetItem + write done, the second GetItem not yet
        expect(writesWhenCalled).toEqual([2]);
      });

      it('should have called onWritten once when the re-read fails', async () => {
        // Given
        const { gateway } = listingSetup({ reads: [getItemXml(), tradingHttpError(500)] });
        const onWritten = jest.fn();

        // When
        const error = await rejectionOf(
          gateway.reviseListing(ACCOUNT_ID, ITEM_ID, REVISION, onWritten),
        );

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
        expect(onWritten).toHaveBeenCalledTimes(1);
      });

      it('should not call onWritten when the write fails', async () => {
        // Given
        const { gateway } = listingSetup({
          reads: [getItemXml()],
          write: reviseFailureXml('21916750'),
        });
        const onWritten = jest.fn();

        // When
        await rejectionOf(gateway.reviseListing(ACCOUNT_ID, ITEM_ID, REVISION, onWritten));

        // Then
        expect(onWritten).not.toHaveBeenCalled();
      });

      it('should not call onWritten when the listing has variations', async () => {
        // Given
        const { gateway } = listingSetup({ reads: [getItemXml(true)] });
        const onWritten = jest.fn();

        // When
        const error = await rejectionOf(
          gateway.reviseListing(ACCOUNT_ID, ITEM_ID, REVISION, onWritten),
        );

        // Then
        expect(error.code).toBe('LISTING_HAS_VARIATIONS');
        expect(onWritten).not.toHaveBeenCalled();
      });
    });

    describe('reviseVariation', () => {
      it('should call onWritten once, after the write and before the re-read', async () => {
        // Given
        const { gateway, request } = listingSetup({
          reads: [getItemXml(true), getItemXml(true)],
        });
        const writesWhenCalled: number[] = [];
        const onWritten = jest.fn(() => {
          writesWhenCalled.push(request.post.mock.calls.length);
        });

        // When
        await gateway.reviseVariation(ACCOUNT_ID, ITEM_ID, 'TS-0', REVISION, onWritten);

        // Then
        expect(onWritten).toHaveBeenCalledTimes(1);
        expect(writesWhenCalled).toEqual([2]);
      });

      it('should have called onWritten once when the re-read fails', async () => {
        // Given
        const { gateway } = listingSetup({ reads: [getItemXml(true), tradingHttpError(500)] });
        const onWritten = jest.fn();

        // When
        const error = await rejectionOf(
          gateway.reviseVariation(ACCOUNT_ID, ITEM_ID, 'TS-0', REVISION, onWritten),
        );

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
        expect(onWritten).toHaveBeenCalledTimes(1);
      });

      it('should not call onWritten when the SKU is unknown', async () => {
        // Given
        const { gateway } = listingSetup({ reads: [getItemXml(true)] });
        const onWritten = jest.fn();

        // When
        const error = await rejectionOf(
          gateway.reviseVariation(ACCOUNT_ID, ITEM_ID, 'NOPE', REVISION, onWritten),
        );

        // Then
        expect(error.code).toBe('NOT_FOUND');
        expect(onWritten).not.toHaveBeenCalled();
      });

      it('should not call onWritten when the write fails', async () => {
        // Given
        const { gateway } = listingSetup({
          reads: [getItemXml(true)],
          write: reviseFailureXml('21916750'),
        });
        const onWritten = jest.fn();

        // When
        await rejectionOf(
          gateway.reviseVariation(ACCOUNT_ID, ITEM_ID, 'TS-0', REVISION, onWritten),
        );

        // Then
        expect(onWritten).not.toHaveBeenCalled();
      });
    });
    describe('errors after an accepted write', () => {
      const getItemFailureXml = (code: string) =>
        `<?xml version="1.0" encoding="UTF-8"?><GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors></GetItemResponse>`;
      const endXml = `<?xml version="1.0" encoding="UTF-8"?><EndFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack></EndFixedPriceItemResponse>`;
      const endFailureXml = (code: string) =>
        `<?xml version="1.0" encoding="UTF-8"?><EndFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors></EndFixedPriceItemResponse>`;

      /** Listing end: GetItem answers `reads` in turn, EndFixedPriceItem answers `end`. */
      const endSetup = (reads: string[], end: string) => {
        const ctx = setup({ found: WRITE_ACCOUNT });
        const queue = [...reads];
        ctx.request.get.mockResolvedValue({ data: EBAY_USER });
        ctx.request.post.mockImplementation(async (_url: string, body: unknown) => ({
          data: String(body).includes('EndFixedPriceItemRequest') ? end : queue.shift(),
        }));
        return ctx;
      };

      const expectOnlyUsualFields = (error: AppError) => {
        expect(error.details).toBeUndefined();
        expect(JSON.stringify({ message: error.message })).not.toContain('secret-ebay');
      };

      it('should turn the re-read failure of endListing into EBAY_API_ERROR', async () => {
        // Given
        const { gateway } = endSetup([getItemXml(), getItemFailureXml('17')], endXml);

        // When
        const error = await rejectionOf(gateway.endListing(ACCOUNT_ID, ITEM_ID, 'NOT_AVAILABLE'));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
        expectOnlyUsualFields(error);
      });

      it('should turn the re-read failure after an already-ended answer (1047) into EBAY_API_ERROR', async () => {
        // Given
        const { gateway } = endSetup(
          [getItemXml(), getItemFailureXml('17')],
          endFailureXml('1047'),
        );

        // When
        const error = await rejectionOf(gateway.endListing(ACCOUNT_ID, ITEM_ID, 'NOT_AVAILABLE'));

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
      });

      it('should keep the code of a failure before the write of endListing', async () => {
        // Given
        const { gateway, request } = endSetup([getItemFailureXml('17')], endXml);

        // When
        const error = await rejectionOf(gateway.endListing(ACCOUNT_ID, ITEM_ID, 'NOT_AVAILABLE'));

        // Then
        expect(error.code).toBe('NOT_FOUND');
        expect(request.post).toHaveBeenCalledTimes(1);
      });

      it.each([['an HTTP 409', httpError(409, { errors: [{ errorId: 1, message: 'nope' }] })]])(
        'should turn the re-read failure of shipOrder (%s) into EBAY_API_ERROR',
        async (_label, failure) => {
          // Given
          const { gateway } = orderSetup({ orders: [ebayOrder('NOT_STARTED'), failure] });

          // When
          const error = await rejectionOf(gateway.shipOrder(ACCOUNT_ID, ORDER_ID, SHIPMENT));

          // Then
          expect(error.code).toBe('EBAY_API_ERROR');
          expectOnlyUsualFields(error);
        },
      );

      it('should keep the code of a failure before the write of shipOrder', async () => {
        // Given
        const { gateway, request } = orderSetup({
          orders: [httpError(404, { errors: [{ errorId: 32100, message: 'nope' }] })],
        });

        // When
        const error = await rejectionOf(gateway.shipOrder(ACCOUNT_ID, ORDER_ID, SHIPMENT));

        // Then
        expect(error.code).toBe('NOT_FOUND');
        expect(request.post).not.toHaveBeenCalled();
      });
    });
  });
});
