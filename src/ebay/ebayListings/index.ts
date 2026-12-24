import type { Listing, ListingContent, ListingDetails, ListingVariation } from '../../contract';
import { AppError } from '../../errors';
import { decimalAmount, type EbayApiClient, invalidResponse, required } from '../ebayApi';
import { isEbayCallError, isTradingQuotaError, tradingErrorCode } from '../ebayErrors';
import { listingUrl } from '../tradingSites';
import { decodeXmlStrings, decodeXmlText } from '../xmlText';
import { type TradingFullDetails, toFullDetails } from './fullDetails';
import {
  compatibilityAttributes,
  type ListingSource,
  type TradingSourceFields,
  toSourceFields,
} from './listingSource';
import {
  asArray,
  count,
  type OneOrMany,
  STOCK_IMAGE,
  type TradingNameValue,
} from './tradingValues';

export type { ListingSource, SourceParty } from './listingSource';
export { asArray, count };

export interface ListingPagination {
  page: number;
  pageSize: number;
}

/** One page of listings, optionally searched: title contains `q` (case-insensitive) or exact SKU. */
export interface ListingQuery extends ListingPagination {
  q?: string;
}

/** Ended listings: those ended from `endedSince` (ISO 8601, at most 90 days back) to now. */
export interface EndedListingQuery extends ListingQuery {
  endedSince: string;
}

type TradingPrice = { value?: string; currencyID?: string };

interface TradingVariation {
  SKU?: string;
  VariationSpecifics?: { NameValueList?: OneOrMany<TradingNameValue> };
  StartPrice?: TradingPrice;
  Quantity?: string;
  SellingStatus?: { QuantitySold?: string };
}

/** Parsed XML (values kept as strings); ebay-api always gives arrays under `*Array` tags. */
interface TradingItem extends TradingFullDetails, Omit<TradingSourceFields, 'Regulatory'> {
  ItemID?: string;
  Title?: string;
  SKU?: string;
  Quantity?: string;
  QuantityAvailable?: string;
  Seller?: { UserID?: string };
  SellingStatus?: {
    CurrentPrice?: TradingPrice;
    QuantitySold?: string;
    ListingStatus?: string;
  };
  PictureDetails?: { GalleryURL?: string; PictureURL?: OneOrMany<string> };
  Variations?: { Variation?: OneOrMany<TradingVariation> };
  /** Raw escaped HTML (stop node), read by the detail only. */
  Description?: string;
  ItemSpecifics?: { NameValueList?: OneOrMany<TradingNameValue> };
  Regulatory?: TradingSourceFields['Regulatory'];
}

interface GetMyeBaySellingResponse {
  ActiveList?: {
    ItemArray?: { Item?: TradingItem[] };
    PaginationResult?: { TotalNumberOfEntries?: string };
  };
}

interface GetSellerListResponse {
  ItemArray?: { Item?: TradingItem[] };
  PaginationResult?: { TotalNumberOfEntries?: string };
}

/** Ack Success always carries the item; failures are thrown by ebay-api. */
interface GetItemResponse {
  Item: TradingItem;
}

// Strings only: the default parser turns "12.50" into 12.5.
// Description (escaped HTML) is left raw: expanding its entities would exceed the parser's limit
// of 10,000 per document; the detail decodes it itself (decodeXmlText).
const STRING_VALUES = {
  parseOptions: { parseTagValue: false, parseAttributeValue: false, stopNodes: ['*.Description'] },
};

// GetItem: entities are decoded by the gateway (decodeXmlStrings), not by the parser, whose
// limit of 10,000 per document a long compatibility list exceeds.
const ITEM_VALUES = {
  parseOptions: { ...STRING_VALUES.parseOptions, processEntities: { enabled: false } },
};

/** GetItem: the item does not exist (or cannot be accessed). */
const ITEM_NOT_FOUND_CODE = '17';
/** EndFixedPriceItem: the listing is already closed. */
const LISTING_CLOSED_CODE = '1047';

const listingNotFound = () => new AppError('NOT_FOUND', 'Listing not found');

/** Runs a Trading call: raw eBay errors go up, an unreadable answer is EBAY_API_ERROR. */
export const callTrading = async <T>(client: EbayApiClient, call: () => Promise<T>): Promise<T> => {
  if (client.config.siteId === undefined) {
    throw new AppError(
      'INTERNAL_ERROR',
      `Marketplace ${client.config.marketplaceId} is not supported by the Trading API`,
    );
  }
  try {
    return await call();
  } catch (error) {
    // eBay errors go up raw: withAccount translates them (fromEbayError, Trading quota included).
    if (error instanceof AppError || isEbayCallError(error)) throw error;
    // Anything else comes from ebay-api reading eBay's XML: an unreadable answer, not a gateway bug.
    throw new AppError('EBAY_API_ERROR', 'Unexpected eBay response: unreadable XML', {
      cause: error,
    });
  }
};

const LISTING_STATUSES: ReadonlyMap<string | undefined, Listing['status']> = new Map([
  ['Active', 'ACTIVE'],
  ['Ended', 'ENDED'],
  ['Completed', 'ENDED'],
]);

/** GetItem and GetSellerList send no GalleryURL: the first PictureURL is the main photo. */
const imageOf = ({ PictureDetails: pictures }: TradingItem): string | null =>
  [...asArray(pictures?.GalleryURL), ...asArray(pictures?.PictureURL)].find(
    (url) => !STOCK_IMAGE.test(url),
  ) ?? null;

const priceOf = (price: TradingPrice | undefined): Listing['price'] => ({
  amount: decimalAmount(price?.value, 'price'),
  currency: required(price?.currencyID, 'currency'),
});

/** Comparable without floats: amounts always carry two decimals. */
const cents = ({ amount }: Listing['price']): bigint => BigInt(amount.replace('.', ''));

type Stock = Pick<Listing, 'quantityAvailable' | 'quantitySold'>;

/** One rule everywhere: still available = listed quantity - quantity sold. */
const stockOf = (quantity: string | undefined, sold: string | undefined, what: string): Stock => {
  const quantitySold = count(sold ?? '0', `${what} sold`);
  const quantityAvailable = count(quantity, what) - quantitySold;
  if (quantityAvailable < 0) throw invalidResponse(`${what} sold above quantity`);
  return { quantityAvailable, quantitySold };
};

/** A simple listing; without Quantity, eBay's QuantityAvailable is already net of sales. */
const itemStockOf = (item: TradingItem, id: string): Stock => {
  const what = `listing ${id} quantity`;
  if (item.Quantity === undefined && item.QuantityAvailable !== undefined) {
    return {
      quantityAvailable: count(item.QuantityAvailable, `${what} available`),
      quantitySold: count(item.SellingStatus?.QuantitySold ?? '0', `${what} sold`),
    };
  }
  return stockOf(item.Quantity, item.SellingStatus?.QuantitySold, what);
};

const variationsOf = (item: TradingItem): TradingVariation[] => asArray(item.Variations?.Variation);

const variationStockOf = (variation: TradingVariation, id: string): Stock =>
  stockOf(
    variation.Quantity,
    variation.SellingStatus?.QuantitySold,
    `listing ${id} variation quantity`,
  );

/** Same rules as the listing: two-decimal price, available = quantity - sold. */
/** Name → value; several values (repeated <Value>) are joined, in eBay order. */
const attributesOf = (
  list: OneOrMany<TradingNameValue> | undefined,
  what: string,
): Record<string, string> =>
  Object.fromEntries(
    asArray(list).map((specific) => [
      required(specific.Name, what),
      required(asArray(specific.Value).join(', '), `${what} value`),
    ]),
  );

const toVariation = (variation: TradingVariation, id: string): ListingVariation => ({
  sku: variation.SKU ?? null,
  attributes: attributesOf(variation.VariationSpecifics?.NameValueList, 'variation attribute'),
  price: priceOf(variation.StartPrice),
  ...variationStockOf(variation, id),
});

/** Price and stock of the listing; a multi-variation one ignores the item-level values. */
const offerOf = (
  item: TradingItem,
  id: string,
): Pick<Listing, 'price' | 'hasVariations'> & Stock => {
  const variations = variationsOf(item);
  if (variations.length === 0) {
    return {
      price: priceOf(item.SellingStatus?.CurrentPrice),
      ...itemStockOf(item, id),
      hasVariations: false,
    };
  }
  const prices = variations.map((variation) => priceOf(variation.StartPrice));
  const stocks = variations.map((variation) => variationStockOf(variation, id));
  return {
    price: prices.reduce((lowest, price) => (cents(price) < cents(lowest) ? price : lowest)),
    quantityAvailable: stocks.reduce((sum, stock) => sum + stock.quantityAvailable, 0),
    quantitySold: stocks.reduce((sum, stock) => sum + stock.quantitySold, 0),
    hasVariations: true,
  };
};

/**
 * One rule for the list and the detail, variations included; missing required fields reject the
 * whole answer.
 */
const toListing = (
  client: EbayApiClient,
  item: TradingItem,
  status: Listing['status'],
): ListingDetails => {
  const id = required(item.ItemID, 'id');
  const { hasVariations, ...offer } = offerOf(item, id);
  return {
    id,
    title: required(item.Title, 'title'),
    // An empty <SKU> is no SKU.
    sku: item.SKU || null,
    ...offer,
    // Built, not eBay's ViewItemURL: the list gives the listing site's domain, not the account's.
    url: listingUrl(client.config.marketplaceId, Boolean(client.config.sandbox), id),
    imageUrl: imageOf(item),
    status,
    hasVariations,
    variations: variationsOf(item).map((variation) => toVariation(variation, id)),
  };
};

/** One page of raw eBay items and eBay's total. */
type TradingPage = { items: TradingItem[]; total: number };

/** `total` is required as soon as eBay sends an ActiveList (absent: no active listing). */
const totalOf = (activeList: GetMyeBaySellingResponse['ActiveList']): number =>
  activeList === undefined
    ? 0
    : count(activeList.PaginationResult?.TotalNumberOfEntries, 'listing total');

const fetchActivePage = async (
  client: EbayApiClient,
  page: number,
  pageSize: number,
): Promise<TradingPage> => {
  const data: GetMyeBaySellingResponse = await callTrading(client, () =>
    client.trading.GetMyeBaySelling(
      { ActiveList: { Include: true, Pagination: { EntriesPerPage: pageSize, PageNumber: page } } },
      STRING_VALUES,
    ),
  );
  return { items: data.ActiveList?.ItemArray?.Item ?? [], total: totalOf(data.ActiveList) };
};

/**
 * Listings ended between `from` and `to` (Trading GetSellerList), most recent first. Only
 * ReturnAll returns the variations; the descriptions it also returns never leave this module.
 */
const fetchEndedPage = async (
  client: EbayApiClient,
  window: { from: string; to: string },
  page: number,
  pageSize: number,
): Promise<TradingPage> => {
  const data = (await callTrading(client, () =>
    client.trading.GetSellerList(
      {
        EndTimeFrom: window.from,
        EndTimeTo: window.to,
        IncludeVariations: true,
        DetailLevel: 'ReturnAll',
        Sort: 1,
        Pagination: { EntriesPerPage: pageSize, PageNumber: page },
      },
      STRING_VALUES,
    ),
  )) as unknown as GetSellerListResponse;
  return {
    items: data.ItemArray?.Item ?? [],
    total: count(data.PaginationResult?.TotalNumberOfEntries, 'listing total'),
  };
};

/** How a search reads eBay: page size, bound and pages read at once. */
interface SearchPlan {
  ebayPageSize: number;
  maxPages: number;
  concurrency: number;
  /** Appended to LISTING_SEARCH_TOO_LARGE's message: how the client narrows the search. */
  narrowHint: string;
}

/** Active listings: eBay's own cap is 25,000 (125 pages of 200); light pages, 5 at once. */
const ACTIVE_SEARCH: SearchPlan = {
  ebayPageSize: 200,
  maxPages: 125,
  concurrency: 5,
  narrowHint: '',
};
/** Ended listings: heavy ReturnAll pages, one at a time, at most 1,000 listings (~30 s). */
const ENDED_SEARCH: SearchPlan = {
  ebayPageSize: 100,
  maxPages: 10,
  concurrency: 1,
  narrowHint: ': use a later endedSince',
};

/** Title contains `q` (case-insensitive), or the SKU of the listing or one of its variations is `q`. */
const matches = (item: TradingItem, listing: Listing, q: string): boolean =>
  listing.title.toLowerCase().includes(q.toLowerCase()) ||
  listing.sku === q ||
  variationsOf(item).some((variation) => variation.SKU === q);

/**
 * Reads every eBay page, keeps the matching listings (each page is mapped and filtered, then
 * dropped), and paginates them. Beyond the plan's bound: LISTING_SEARCH_TOO_LARGE after one call.
 */
const search = async (
  fetchPage: (page: number, pageSize: number) => Promise<TradingPage>,
  toListingOf: (item: TradingItem) => ListingDetails,
  { q, page, pageSize }: Required<ListingQuery>,
  { ebayPageSize, maxPages, concurrency, narrowHint }: SearchPlan,
): Promise<{ items: ListingDetails[]; total: number }> => {
  const found = ({ items }: TradingPage): ListingDetails[] =>
    items
      .map((item) => ({ item, listing: toListingOf(item) }))
      .filter(({ item, listing }) => matches(item, listing, q))
      .map(({ listing }) => listing);

  const first = await fetchPage(1, ebayPageSize);
  const pages = Math.ceil(first.total / ebayPageSize);
  if (pages > maxPages) {
    const limit = maxPages * ebayPageSize;
    throw new AppError(
      'LISTING_SEARCH_TOO_LARGE',
      `Too many listings to search (over ${limit})${narrowHint}`,
      { details: { limit } },
    );
  }
  const listings = found(first);
  for (let start = 2; start <= pages; start += concurrency) {
    const batch = Array.from(
      { length: Math.min(concurrency, pages - start + 1) },
      (_, index) => start + index,
    );
    const results = await Promise.all(
      batch.map(async (number) => found(await fetchPage(number, ebayPageSize))),
    );
    listings.push(...results.flat());
  }
  const offset = (page - 1) * pageSize;
  return { items: listings.slice(offset, offset + pageSize), total: listings.length };
};

/** Active listings of the client's seller (Trading GetMyeBaySelling), one page or a search. */
export async function fetchActiveListings(
  client: EbayApiClient,
  { page, pageSize, q }: ListingQuery,
): Promise<{ items: ListingDetails[]; total: number }> {
  const toActive = (item: TradingItem) => toListing(client, item, 'ACTIVE');
  if (q !== undefined) {
    return search(
      (number, size) => fetchActivePage(client, number, size),
      toActive,
      { q, page, pageSize },
      ACTIVE_SEARCH,
    );
  }
  const { items, total } = await fetchActivePage(client, page, pageSize);
  return { items: items.map(toActive), total };
}

/** Listings of the client's seller ended since `endedSince`, sold or not (GetSellerList). */
export async function fetchEndedListings(
  client: EbayApiClient,
  { page, pageSize, q, endedSince }: EndedListingQuery,
): Promise<{ items: ListingDetails[]; total: number }> {
  // One window for every page of a search; at most 90 days, under GetSellerList's 120.
  const window = {
    from: new Date(endedSince).toISOString(),
    to: new Date(Date.now()).toISOString(),
  };
  // The end time is past: the listing is ended, whatever eBay's ListingStatus says.
  const toEnded = (item: TradingItem) => toListing(client, item, 'ENDED');
  if (q !== undefined) {
    return search(
      (number, size) => fetchEndedPage(client, window, number, size),
      toEnded,
      { q, page, pageSize },
      ENDED_SEARCH,
    );
  }
  const { items, total } = await fetchEndedPage(client, window, page, pageSize);
  return { items: items.map(toEnded), total };
}

/** GetItem options of the detail only: the description and specifics always, the compatibilities on demand. */
type ItemContentRequest = {
  DetailLevel?: 'ItemReturnDescription';
  IncludeItemSpecifics?: true;
  IncludeItemCompatibilityList?: true;
};

/** The raw item of the seller named `sellerUsername` and its listing (Trading GetItem). */
const fetchItem = async (
  client: EbayApiClient,
  itemId: string,
  sellerUsername: () => Promise<string>,
  content: ItemContentRequest,
): Promise<{ item: TradingItem; listing: ListingDetails }> => {
  const data = await callTrading(client, async (): Promise<GetItemResponse> => {
    try {
      // ebay-api types numbers, but ITEM_VALUES keeps every value a string.
      const raw = await client.trading.GetItem({ ItemID: itemId, ...content }, ITEM_VALUES);
      return decodeXmlStrings(raw, 'Description') as unknown as GetItemResponse;
    } catch (error) {
      // An exhausted quota wins: the item may well exist.
      if (!isTradingQuotaError(error) && tradingErrorCode(error) === ITEM_NOT_FOUND_CODE) {
        throw listingNotFound();
      }
      throw error;
    }
  });
  const item = data.Item;
  const seller = item.Seller?.UserID?.toLowerCase();
  if (seller !== (await sellerUsername()).toLowerCase()) {
    throw listingNotFound();
  }
  const status = LISTING_STATUSES.get(item.SellingStatus?.ListingStatus);
  if (!status) throw invalidResponse('listing status unknown');
  return { item, listing: toListing(client, item, status) };
};

/**
 * One listing of the seller named `sellerUsername` (Trading GetItem). Trading identifies the
 * seller by username, not by the immutable user id: another seller's listing is NOT_FOUND.
 */
export async function fetchListing(
  client: EbayApiClient,
  itemId: string,
  sellerUsername: () => Promise<string>,
): Promise<ListingDetails> {
  return (await fetchItem(client, itemId, sellerUsername, {})).listing;
}

/** eBay only sends Item.Description at this level. */
const CONTENT_REQUEST = {
  DetailLevel: 'ItemReturnDescription',
  IncludeItemSpecifics: true,
} satisfies ItemContentRequest;

const descriptionAndSpecifics = (
  item: TradingItem,
): Pick<ListingContent, 'description' | 'specifics'> => ({
  description: decodeXmlText(item.Description),
  specifics: asArray(item.ItemSpecifics?.NameValueList).map((specific) => ({
    name: required(specific.Name, 'item specific'),
    values: asArray(specific.Value),
  })),
});

export type ListingContentOptions = { includeCompatibilities: boolean; includeDetails?: boolean };

/**
 * Same as fetchListing, plus the decoded description, the specifics and, on demand, the
 * compatibilities and the details block (read from the same answer, no extra option).
 */
export async function fetchListingContent(
  client: EbayApiClient,
  itemId: string,
  sellerUsername: () => Promise<string>,
  { includeCompatibilities, includeDetails }: ListingContentOptions,
): Promise<ListingContent> {
  const { item, listing } = await fetchItem(client, itemId, sellerUsername, {
    ...CONTENT_REQUEST,
    ...(includeCompatibilities ? { IncludeItemCompatibilityList: true } : {}),
  });
  return {
    ...listing,
    ...descriptionAndSpecifics(item),
    ...(includeCompatibilities
      ? {
          compatibilities: asArray(item.ItemCompatibilityList?.Compatibility).map(
            (compatibility) => ({
              attributes: attributesOf(
                compatibilityAttributes(compatibility),
                'compatibility attribute',
              ),
              notes: compatibility.CompatibilityNotes || null,
            }),
          ),
        }
      : {}),
    ...(includeDetails ? { details: toFullDetails(item, listing.id) } : {}),
  };
}

/** Everything a validation request is built from, in one GetItem. Internal: never a public answer. */
export async function fetchListingSource(
  client: EbayApiClient,
  itemId: string,
  sellerUsername: () => Promise<string>,
): Promise<ListingSource> {
  const { item, listing } = await fetchItem(client, itemId, sellerUsername, {
    ...CONTENT_REQUEST,
    IncludeItemCompatibilityList: true,
  });
  return {
    ...listing,
    ...descriptionAndSpecifics(item),
    details: toFullDetails(item, listing.id),
    ...toSourceFields(item),
  };
}

/** A listing change: at least one field; only the fields given are sent to eBay. */
export interface ListingRevision {
  price?: string;
  /** Quantity still available, sales excluded (as `Listing.quantityAvailable`). */
  quantityAvailable?: number;
}

/**
 * Changes the price and/or quantity of one listing (of one of its variations when `sku` is given)
 * in a single Trading ReviseInventoryStatus:
 * eBay applies both or none, and leaves the rest of the listing as is.
 */
export async function reviseInventoryStatus(
  client: EbayApiClient,
  itemId: string,
  { price, quantityAvailable }: ListingRevision,
  sku?: string,
): Promise<void> {
  // No currency: eBay keeps the listing's own. Quantity here is the quantity available.
  const InventoryStatus = {
    ItemID: itemId,
    // A variation is addressed by its SKU (eBay refuses a variation listing without it).
    ...(sku === undefined ? {} : { SKU: sku }),
    ...(price === undefined ? {} : { StartPrice: price }),
    ...(quantityAvailable === undefined ? {} : { Quantity: quantityAvailable }),
  };
  await callTrading(client, () =>
    client.trading.ReviseInventoryStatus({ InventoryStatus }, STRING_VALUES),
  );
}

/** Why a listing is ended early, in the gateway's own words. */
export type EndReason = 'NOT_AVAILABLE' | 'INCORRECT' | 'LOST_OR_BROKEN' | 'OTHER_LISTING_ERROR';

const ENDING_REASONS: Record<EndReason, string> = {
  NOT_AVAILABLE: 'NotAvailable',
  INCORRECT: 'Incorrect',
  LOST_OR_BROKEN: 'LostOrBroken',
  OTHER_LISTING_ERROR: 'OtherListingError',
};

/** Ends one fixed-price listing before its term (Trading EndFixedPriceItem). */
export async function endFixedPriceItem(
  client: EbayApiClient,
  itemId: string,
  reason: EndReason,
): Promise<void> {
  await callTrading(client, async () => {
    try {
      await client.trading.EndFixedPriceItem(
        { ItemID: itemId, EndingReason: ENDING_REASONS[reason] },
        STRING_VALUES,
      );
    } catch (error) {
      // Ended between our read and this write: the goal is reached, the caller reads it again.
      if (tradingErrorCode(error) === LISTING_CLOSED_CODE) return;
      throw error;
    }
  });
}
