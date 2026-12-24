import type { EbayGateway, Listing } from '../../ebay';
import type { AppError } from '../../errors';
import {
  createInMemoryIdempotencyStore,
  createTestIdempotencyGuard,
} from '../../testing/inMemoryIdempotencyStore';
import { IdempotencyGuard } from '../idempotency';
import { ListingService } from '.';

const NOW = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW - days * DAY_MS).toISOString();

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
  sku: null,
};

const ENDED_LISTING: Listing = { ...LISTING, status: 'ENDED' };

const setup = () => {
  const ebay: jest.Mocked<
    Pick<
      EbayGateway,
      | 'listActiveListings'
      | 'listEndedListings'
      | 'getListing'
      | 'getListingContent'
      | 'reviseListing'
      | 'reviseVariation'
      | 'endListing'
      | 'validateListing'
    >
  > = {
    listActiveListings: jest.fn().mockResolvedValue({ items: [LISTING], total: 1 }),
    listEndedListings: jest.fn().mockResolvedValue({ items: [ENDED_LISTING], total: 1 }),
    getListing: jest.fn().mockResolvedValue(LISTING),
    getListingContent: jest.fn().mockResolvedValue(LISTING),
    reviseListing: jest.fn().mockResolvedValue(LISTING),
    reviseVariation: jest.fn().mockResolvedValue(LISTING),
    endListing: jest.fn().mockResolvedValue(LISTING),
    validateListing: jest.fn(),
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
    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    describe('endedSince', () => {
      it.each([
        ['without q', undefined],
        ['with q', 'lamp'],
      ])('should default endedSince to 30 days ago (%s)', async (_label, q) => {
        // Given
        const { ebay, service } = setup();

        // When
        await service.listListings(ACCOUNT_ID, { status: 'ended', q });

        // Then
        expect(ebay.listEndedListings).toHaveBeenCalledWith(
          ACCOUNT_ID,
          expect.objectContaining({ endedSince: daysAgo(30) }),
        );
      });

      it('should pass a given endedSince to the gateway as an ISO string', async () => {
        // Given
        const { ebay, service } = setup();

        // When
        await service.listListings(ACCOUNT_ID, {
          status: 'ended',
          endedSince: '2026-12-01T00:00:00Z',
        });

        // Then
        expect(ebay.listEndedListings).toHaveBeenCalledWith(ACCOUNT_ID, {
          page: 1,
          pageSize: 25,
          endedSince: new Date('2026-12-01T00:00:00Z').toISOString(),
        });
      });

      it('should accept an endedSince of exactly 90 days ago', async () => {
        // Given
        const { ebay, service } = setup();

        // When
        await service.listListings(ACCOUNT_ID, { status: 'ended', endedSince: daysAgo(90) });

        // Then
        expect(ebay.listEndedListings).toHaveBeenCalledWith(
          ACCOUNT_ID,
          expect.objectContaining({ endedSince: daysAgo(90) }),
        );
      });

      it.each([
        ['an offset instead of Z', { status: 'ended', endedSince: '2026-12-01T00:00:00+01:00' }],
        [
          'a date in the future',
          { status: 'ended', endedSince: new Date(NOW + 1000).toISOString() },
        ],
        [
          'a date 1 ms beyond 90 days',
          { status: 'ended', endedSince: new Date(NOW - 90 * DAY_MS - 1).toISOString() },
        ],
        ['status active', { status: 'active', endedSince: daysAgo(1) }],
        ['no status', { endedSince: daysAgo(1) }],
      ])('should reject %s with VALIDATION_ERROR, without calling eBay', async (_label, query) => {
        // Given
        const { ebay, service } = setup();

        // When
        const error = await rejectionOf(service.listListings(ACCOUNT_ID, query));

        // Then
        expect(error.code).toBe('VALIDATION_ERROR');
        expect(ebay.listActiveListings).not.toHaveBeenCalled();
        expect(ebay.listEndedListings).not.toHaveBeenCalled();
      });
    });

    describe('search', () => {
      it('should pass the trimmed q to the active listings', async () => {
        // Given
        const { ebay, service } = setup();

        // When
        await service.listListings(ACCOUNT_ID, { q: '  lamp  ' });

        // Then
        expect(ebay.listActiveListings).toHaveBeenCalledWith(ACCOUNT_ID, {
          page: 1,
          pageSize: 25,
          q: 'lamp',
        });
      });

      it('should read the ended listings with the page, the page size and q', async () => {
        // Given
        const { ebay, service } = setup();

        // When
        const page = await service.listListings(ACCOUNT_ID, {
          status: 'ended',
          q: 'lamp',
          page: '2',
          pageSize: '10',
        });

        // Then
        expect(ebay.listEndedListings).toHaveBeenCalledWith(ACCOUNT_ID, {
          page: 2,
          pageSize: 10,
          q: 'lamp',
          endedSince: daysAgo(30),
        });
        expect(ebay.listActiveListings).not.toHaveBeenCalled();
        expect(page).toEqual({ items: [ENDED_LISTING], page: 2, pageSize: 10, total: 1 });
      });

      it('should not send q to the ended listings when there is none', async () => {
        // Given
        const { ebay, service } = setup();

        // When
        await service.listListings(ACCOUNT_ID, { status: 'ended' });

        // Then
        expect(ebay.listEndedListings).toHaveBeenCalledWith(ACCOUNT_ID, {
          page: 1,
          pageSize: 25,
          endedSince: daysAgo(30),
        });
      });

      it.each([
        ['an unknown status', { status: 'draft' }],
        ['a blank q', { q: '   ' }],
        ['an empty q', { q: '' }],
        ['a q of 81 characters', { q: 'a'.repeat(81) }],
      ])('should reject %s with VALIDATION_ERROR, without calling eBay', async (_label, query) => {
        // Given
        const { ebay, service } = setup();

        // When
        const error = await rejectionOf(service.listListings(ACCOUNT_ID, query));

        // Then
        expect(error.code).toBe('VALIDATION_ERROR');
        expect(ebay.listActiveListings).not.toHaveBeenCalled();
        expect(ebay.listEndedListings).not.toHaveBeenCalled();
      });

      it('should accept a q of 80 characters', async () => {
        // Given
        const { ebay, service } = setup();

        // When
        await service.listListings(ACCOUNT_ID, { q: 'a'.repeat(80) });

        // Then
        expect(ebay.listActiveListings).toHaveBeenCalledTimes(1);
      });
    });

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
        const error = await rejectionOf(service.getListing(accountId, itemId, {}));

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
