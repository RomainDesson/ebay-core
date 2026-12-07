import { AppError } from '../../errors';
import { listingUrl } from '.';

describe('listingUrl', () => {
  it('should build the production url of a listing on the marketplace', () => {
    // When
    const url = listingUrl('EBAY_FR', false, '123');

    // Then
    expect(url).toBe('https://www.ebay.fr/itm/123');
  });

  it('should build the sandbox url of a listing', () => {
    // When
    const url = listingUrl('EBAY_FR', true, '123');

    // Then
    expect(url).toBe('https://www.sandbox.ebay.fr/itm/123');
  });

  it.each([['EBAY_XX']])('should throw INTERNAL_ERROR for the marketplace %s', (marketplaceId) => {
    // When
    const call = () => listingUrl(marketplaceId, false, '123');

    // Then
    expect(call).toThrow(AppError);
    expect(call).toThrow(expect.objectContaining({ code: 'INTERNAL_ERROR' }));
  });
});
