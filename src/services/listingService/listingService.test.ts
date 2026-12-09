import type { EbayGateway, Listing } from '../../ebay';
import type { AppError } from '../../errors';
import {
  createInMemoryIdempotencyStore,
  createTestIdempotencyGuard,
} from '../../testing/inMemoryIdempotencyStore';
import { IdempotencyGuard } from '../idempotency';
import { ListingService } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';

const LISTING: Listing = {
  id: '110553212345',
  title: 'Vintage lamp',
  price: { amount: '12.50', currency: 'EUR' },
  quantityAvailable: 2,
  quantitySold: 1,
  url: 'https://www.ebay.fr/itm/110553212345',
  imageUrl: null,
  status: 'ACTIVE',
  hasVariations: false,
};

const setup = () => {
  const ebay: jest.Mocked<
    Pick<
      EbayGateway,
      'listActiveListings' | 'getListing' | 'reviseListing' | 'reviseVariation' | 'endListing'
    >
  > = {
    listActiveListings: jest.fn().mockResolvedValue({ items: [LISTING], total: 1 }),
    getListing: jest.fn().mockResolvedValue(LISTING),
    reviseListing: jest.fn().mockResolvedValue(LISTING),
    reviseVariation: jest.fn().mockResolvedValue(LISTING),
    endListing: jest.fn().mockResolvedValue(LISTING),
  };
  return { ebay, service: new ListingService({ ebay, idempotency: createTestIdempotencyGuard() }) };
};

const rejectionOf = async (promise: Promise<unknown>): Promise<AppError> => {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the promise to reject');
};

describe('ListingService', () => {
  describe('listListings', () => {
    it('should read numeric strings (query string) and numbers (MCP)', async () => {
      // Given
      const { ebay, service } = setup();

      // When
      await service.listListings(ACCOUNT_ID, { status: 'active', page: '2', pageSize: '10' });
      await service.listListings(ACCOUNT_ID, { page: 3, pageSize: 100 });

      // Then
      expect(ebay.listActiveListings).toHaveBeenNthCalledWith(1, ACCOUNT_ID, {
        page: 2,
        pageSize: 10,
      });
      expect(ebay.listActiveListings).toHaveBeenNthCalledWith(2, ACCOUNT_ID, {
        page: 3,
        pageSize: 100,
      });
    });

    it.each([
      ['a non-integer page', { page: '1.5' }],
      ['an empty page', { page: '' }],
      ['a page size of 0', { pageSize: '0' }],
    ])('should reject %s with VALIDATION_ERROR, without calling eBay', async (_label, query) => {
      // Given
      const { ebay, service } = setup();

      // When
      const error = await rejectionOf(service.listListings(ACCOUNT_ID, query));

      // Then
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(ebay.listActiveListings).not.toHaveBeenCalled();
    });

    it('should list the invalid fields in the details of the VALIDATION_ERROR', async () => {
      // Given
      const { service } = setup();

      // When
      const error = await rejectionOf(
        service.listListings(ACCOUNT_ID, { status: 'sold', pageSize: '0' }),
      );

      // Then
      expect(error.details).toEqual({
        issues: expect.arrayContaining([
          { path: 'status', message: expect.any(String) },
          { path: 'pageSize', message: expect.any(String) },
        ]),
      });
    });
  });

  describe('getListing', () => {
    it.each([
      ['a non-UUID account id', 'not-a-uuid', '110553212345'],
      ['a letters-only item id', ACCOUNT_ID, 'abc'],
      ['an item id with a letter', ACCOUNT_ID, '12a'],
      ['an empty item id', ACCOUNT_ID, ''],
    ])(
      'should answer NOT_FOUND for %s, without calling eBay',
      async (_label, accountId, itemId) => {
        // Given
        const { ebay, service } = setup();

        // When
        const error = await rejectionOf(service.getListing(accountId, itemId));

        // Then
        expect(error.code).toBe('NOT_FOUND');
        expect(ebay.getListing).not.toHaveBeenCalled();
      },
    );
  });

  describe('updates with an Idempotency-Key', () => {
    const setupWithStore = () => {
      const { ebay } = setup();
      const { store } = createInMemoryIdempotencyStore();
      const service = new ListingService({ ebay, idempotency: new IdempotencyGuard({ store }) });
      return { ebay, store, service };
    };

    it('should reserve the key on the PATCH route of the listing', async () => {
      // Given
      const { store, service } = setupWithStore();

      // When
      await service.updateListing(ACCOUNT_ID, '110553212345', { price: '15.00' }, 'key-1');

      // Then
      expect(store.reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: ACCOUNT_ID,
          key: 'key-1',
          route: `PATCH /accounts/${ACCOUNT_ID}/listings/110553212345`,
        }),
      );
    });

    it('should reserve the key on the PATCH route of the variation', async () => {
      // Given
      const { store, service } = setupWithStore();

      // When
      await service.updateVariation(
        ACCOUNT_ID,
        '110553212345',
        'TS-1',
        { price: '15.00' },
        'key-1',
      );

      // Then
      expect(store.reserve).toHaveBeenCalledWith(
        expect.objectContaining({
          route: `PATCH /accounts/${ACCOUNT_ID}/listings/110553212345/variations/TS-1`,
        }),
      );
    });

    it.each([
      ['a malformed item id', ACCOUNT_ID, 'abc', { price: '15.00' }, 'NOT_FOUND'],
      ['an invalid body', ACCOUNT_ID, '110553212345', { price: 'x' }, 'VALIDATION_ERROR'],
    ])(
      'should refuse %s before reserving the key',
      async (_label, accountId, itemId, body, code) => {
        // Given
        const { ebay, store, service } = setupWithStore();

        // When
        const error = await rejectionOf(service.updateListing(accountId, itemId, body, 'key-1'));

        // Then
        expect(error.code).toBe(code);
        expect(store.reserve).not.toHaveBeenCalled();
        expect(ebay.reviseListing).not.toHaveBeenCalled();
      },
    );

    it('should refuse a malformed SKU or an invalid body on a variation before reserving the key', async () => {
      // Given
      const { store, service } = setupWithStore();

      // When
      const badSku = await rejectionOf(
        service.updateVariation(ACCOUNT_ID, '110553212345', '', { price: '15.00' }, 'key-1'),
      );
      const badBody = await rejectionOf(
        service.updateVariation(ACCOUNT_ID, '110553212345', 'TS-1', {}, 'key-1'),
      );

      // Then
      expect(badSku.code).toBe('NOT_FOUND');
      expect(badBody.code).toBe('VALIDATION_ERROR');
      expect(store.reserve).not.toHaveBeenCalled();
    });
  });
});
