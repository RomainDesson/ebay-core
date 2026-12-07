import { AppError } from '../../errors';

/** Trading API site ids by marketplace; only the marketplaces in use. */
const TRADING_SITE_IDS: ReadonlyMap<string, number> = new Map([['EBAY_FR', 71]]);

/** Web domain of each marketplace served by Trading. */
const MARKETPLACE_DOMAINS: ReadonlyMap<string | undefined, string> = new Map([
  ['EBAY_FR', 'ebay.fr'],
]);

/** Page of a listing on the account's marketplace (sandbox site in sandbox). */
export const listingUrl = (
  marketplaceId: string | undefined,
  sandbox: boolean,
  itemId: string,
): string => {
  const domain = MARKETPLACE_DOMAINS.get(marketplaceId);
  if (domain === undefined) {
    throw new AppError(
      'INTERNAL_ERROR',
      `Marketplace ${marketplaceId} is not supported by the Trading API`,
    );
  }
  return `https://www.${sandbox ? 'sandbox.' : ''}${domain}/itm/${itemId}`;
};

/** Site id for the account's marketplace, undefined when the Trading API cannot serve it. */
export const tradingSiteId = (marketplaceId: string): number | undefined =>
  TRADING_SITE_IDS.get(marketplaceId);
