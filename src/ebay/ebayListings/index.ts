import { AppError } from '../../errors';
import { decimalAmount, type EbayApiClient, invalidResponse, required } from '../ebayApi';
import { isTradingQuotaError, tradingErrorCode } from '../ebayErrors';
import { listingUrl } from '../tradingSites';

/** A listing of the seller, in the gateway's own format. */
export interface Listing {
  id: string;
  title: string;
  /** Decimal string with two decimals ("12.50"), never a float. */
  price: { amount: string; currency: string };
  /** Quantity still available for sale: listed quantity minus quantity sold. */
  quantityAvailable: number;
  /** Quantity already sold on this listing. */
  quantitySold: number;
  /** Listing page on the account's marketplace. */
  url: string;
  /** Gallery photo; null when the listing has none (eBay's stock image is dropped). */
  imageUrl: string | null;
  status: 'ACTIVE' | 'ENDED';
  /** Multi-variation listing: lowest variation price, quantities summed over the variations. */
  hasVariations: boolean;
}

/** One variation of a multi-variation listing (detail only). */
export interface ListingVariation {
  /** null when the seller created the variation without SKU: it cannot be changed then. */
  sku: string | null;
  /** Variation specifics, e.g. { Size: 'M', Color: 'Blue' }. */
  attributes: Record<string, string>;
  price: Listing['price'];
  quantityAvailable: number;
  quantitySold: number;
}

/** A listing with its variations (empty for a single-variation listing). */
export interface ListingDetails extends Listing {
  variations: ListingVariation[];
}

export interface ListingPagination {
  page: number;
  pageSize: number;
}

/** The XML parser gives one element as an object, several as an array. */
type OneOrMany<T> = T | T[];

const asArray = <T>(value: OneOrMany<T> | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

type TradingPrice = { value?: string; currencyID?: string };

interface TradingVariation {
  SKU?: string;
  VariationSpecifics?: { NameValueList?: OneOrMany<{ Name?: string; Value?: OneOrMany<string> }> };
  StartPrice?: TradingPrice;
  Quantity?: string;
  SellingStatus?: { QuantitySold?: string };
}

/** Parsed XML (values kept as strings); ebay-api always gives arrays under `*Array` tags. */
interface TradingItem {
  ItemID?: string;
  Title?: string;
  Quantity?: string;
  Seller?: { UserID?: string };
  SellingStatus?: {
    CurrentPrice?: TradingPrice;
    QuantitySold?: string;
    ListingStatus?: string;
  };
  PictureDetails?: { GalleryURL?: string };
  Variations?: { Variation?: OneOrMany<TradingVariation> };
}

interface GetMyeBaySellingResponse {
  ActiveList?: {
    ItemArray?: { Item?: TradingItem[] };
    PaginationResult?: { TotalNumberOfEntries?: string };
  };
}

/** Ack Success always carries the item; failures are thrown by ebay-api. */
interface GetItemResponse {
  Item: TradingItem;
}

// Strings only: the default parser turns "12.50" into 12.5.
const STRING_VALUES = { parseOptions: { parseTagValue: false, parseAttributeValue: false } };

/** GetItem: the item does not exist (or cannot be accessed). */
const ITEM_NOT_FOUND_CODE = '17';
/** EndFixedPriceItem: the listing is already closed. */
const LISTING_CLOSED_CODE = '1047';

const listingNotFound = () => new AppError('NOT_FOUND', 'Listing not found');

const callTrading = async <T>(client: EbayApiClient, call: () => Promise<T>): Promise<T> => {
  if (client.config.siteId === undefined) {
    throw new AppError(
      'INTERNAL_ERROR',
      `Marketplace ${client.config.marketplaceId} is not supported by the Trading API`,
    );
  }
  // Errors go up raw: withAccount translates them (fromEbayError, Trading quota included).
  return call();
};

const count = (value: string | undefined, what: string): number => {
  if (value === undefined || !/^\d+$/.test(value)) throw invalidResponse(`listing ${what} invalid`);
  return Number(value);
};

const LISTING_STATUSES: ReadonlyMap<string | undefined, Listing['status']> = new Map([
  ['Active', 'ACTIVE'],
  ['Ended', 'ENDED'],
  ['Completed', 'ENDED'],
]);

/** eBay's placeholder for a listing without photo (e.g. pics.ebaystatic.com/aw/pics/stockimage1.jpg). */
const STOCK_IMAGE = /^https:\/\/[^/]*ebaystatic\.com\/.*\/stockimage\d*\.\w+$/;

const imageOf = (item: TradingItem): string | null => {
  const url = item.PictureDetails?.GalleryURL;
  return url === undefined || STOCK_IMAGE.test(url) ? null : url;
};

const priceOf = (price: TradingPrice | undefined): Listing['price'] => ({
  amount: decimalAmount(price?.value, 'price'),
  currency: required(price?.currencyID, 'currency'),
});

/** Comparable without floats: amounts always carry two decimals. */
const cents = ({ amount }: Listing['price']): bigint => BigInt(amount.replace('.', ''));

type Stock = Pick<Listing, 'quantityAvailable' | 'quantitySold'>;

/** One rule everywhere: still available = listed quantity - quantity sold. */
const stockOf = (quantity: string | undefined, sold: string | undefined): Stock => {
  const quantitySold = count(sold ?? '0', 'quantity sold');
  const quantityAvailable = count(quantity, 'quantity') - quantitySold;
  if (quantityAvailable < 0) throw invalidResponse('listing quantity sold above quantity');
  return { quantityAvailable, quantitySold };
};

const variationsOf = (item: TradingItem): TradingVariation[] => asArray(item.Variations?.Variation);

/** Same rules as the listing: two-decimal price, available = quantity - sold. */
const toVariation = (variation: TradingVariation): ListingVariation => ({
  sku: variation.SKU ?? null,
  attributes: Object.fromEntries(
    asArray(variation.VariationSpecifics?.NameValueList).map((specific) => [
      required(specific.Name, 'variation attribute'),
      // Several values (repeated <Value>) are joined, in eBay order: attributes stay strings.
      required(asArray(specific.Value).join(', '), 'variation attribute value'),
    ]),
  ),
  price: priceOf(variation.StartPrice),
  ...stockOf(variation.Quantity, variation.SellingStatus?.QuantitySold),
});

/** Price and stock of the listing; a multi-variation one ignores the item-level values. */
const offerOf = (item: TradingItem): Pick<Listing, 'price' | 'hasVariations'> & Stock => {
  const variations = variationsOf(item);
  if (variations.length === 0) {
    return {
      price: priceOf(item.SellingStatus?.CurrentPrice),
      ...stockOf(item.Quantity, item.SellingStatus?.QuantitySold),
      hasVariations: false,
    };
  }
  const prices = variations.map((variation) => priceOf(variation.StartPrice));
  const stocks = variations.map((variation) =>
    stockOf(variation.Quantity, variation.SellingStatus?.QuantitySold),
  );
  return {
    price: prices.reduce((lowest, price) => (cents(price) < cents(lowest) ? price : lowest)),
    quantityAvailable: stocks.reduce((sum, stock) => sum + stock.quantityAvailable, 0),
    quantitySold: stocks.reduce((sum, stock) => sum + stock.quantitySold, 0),
    hasVariations: true,
  };
};

/** One rule for the list and the detail; missing required fields reject the whole answer. */
const toListing = (
  client: EbayApiClient,
  item: TradingItem,
  status: Listing['status'],
): Listing => {
  const id = required(item.ItemID, 'id');
  const { hasVariations, ...offer } = offerOf(item);
  return {
    id,
    title: required(item.Title, 'title'),
    ...offer,
    // Built, not eBay's ViewItemURL: the list gives the listing site's domain, not the account's.
    url: listingUrl(client.config.marketplaceId, Boolean(client.config.sandbox), id),
    imageUrl: imageOf(item),
    status,
    hasVariations,
  };
};

/** `total` is required as soon as eBay sends an ActiveList (absent: no active listing). */
const totalOf = (activeList: GetMyeBaySellingResponse['ActiveList']): number =>
  activeList === undefined ? 0 : count(activeList.PaginationResult?.TotalNumberOfEntries, 'total');

/** Active listings of the client's seller (Trading GetMyeBaySelling), one page. */
export async function fetchActiveListings(
  client: EbayApiClient,
  { page, pageSize }: ListingPagination,
): Promise<{ items: Listing[]; total: number }> {
  const data: GetMyeBaySellingResponse = await callTrading(client, () =>
    client.trading.GetMyeBaySelling(
      { ActiveList: { Include: true, Pagination: { EntriesPerPage: pageSize, PageNumber: page } } },
      STRING_VALUES,
    ),
  );
  const activeList = data.ActiveList;
  return {
    items: (activeList?.ItemArray?.Item ?? []).map((item) => toListing(client, item, 'ACTIVE')),
    total: totalOf(activeList),
  };
}

/**
 * One listing of the seller named `sellerUsername` (Trading GetItem). Trading identifies the
 * seller by username, not by the immutable user id: another seller's listing is NOT_FOUND.
 */
export async function fetchListing(
  client: EbayApiClient,
  itemId: string,
  sellerUsername: () => Promise<string>,
): Promise<ListingDetails> {
  const data = await callTrading(client, async (): Promise<GetItemResponse> => {
    try {
      // ebay-api types numbers, but STRING_VALUES keeps every value a string.
      return (await client.trading.GetItem(
        { ItemID: itemId },
        STRING_VALUES,
      )) as unknown as GetItemResponse;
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
  return { ...toListing(client, item, status), variations: variationsOf(item).map(toVariation) };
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
