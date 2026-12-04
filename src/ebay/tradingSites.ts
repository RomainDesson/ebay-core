/** Trading API site ids by marketplace; only the marketplaces in use. */
const TRADING_SITE_IDS: ReadonlyMap<string, number> = new Map([['EBAY_FR', 71]]);

/** Site id for the account's marketplace, undefined when the Trading API cannot serve it. */
export const tradingSiteId = (marketplaceId: string): number | undefined =>
  TRADING_SITE_IDS.get(marketplaceId);
