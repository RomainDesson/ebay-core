import type { EbayGateway, Listing } from '../../ebay';
import type { AppError } from '../../errors';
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
  return { ebay, service: new ListingService({ ebay }) };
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
});
