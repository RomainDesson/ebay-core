import { AppError } from '../../errors';
import { type EbayApiClient, invalidResponse } from '../ebayApi';
import { fromEbayError } from '../ebayErrors';

/** A listing of the seller, in the gateway's own format. */
export interface Listing {
  id: string;
  title: string;
  /** Decimal string as eBay gives it ("12.50"), never a float. */
  price: { amount: string; currency: string };
  /** Quantity still available. */
  quantity: number;
  quantitySold: number;
  url: string;
  imageUrl: string | null;
  status: 'ACTIVE' | 'ENDED';
}

export interface ListingPagination {
  page: number;
  pageSize: number;
}

/** Parsed XML (values kept as strings); ebay-api always gives arrays under `*Array` tags. */
interface TradingItem {
  ItemID?: string;
  Title?: string;
  Quantity?: string;
  QuantityAvailable?: string;
  Seller?: { UserID?: string };
  SellingStatus?: {
    CurrentPrice?: { value?: string; currencyID?: string };
    QuantitySold?: string;
    ListingStatus?: string;
  };
  ListingDetails?: { ViewItemURL?: string };
  PictureDetails?: { GalleryURL?: string };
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

/** Trading error codes for an exhausted call quota (HTTP 200 + Ack Failure). */
const QUOTA_ERROR_CODES = new Set(['518', '218050']);
/** GetItem: the item does not exist (or cannot be accessed). */
const ITEM_NOT_FOUND_CODE = '17';

const listingNotFound = () => new AppError('NOT_FOUND', 'Listing not found');

const tradingErrorCode = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || !('errorCode' in error)) return undefined;
  return error.errorCode === undefined ? undefined : String(error.errorCode);
};

/** Trading answers some failures in HTTP 200 + Ack Failure: read its error code first. */
const fromTradingError = (error: unknown): AppError => {
  const code = tradingErrorCode(error);
  if (code !== undefined && QUOTA_ERROR_CODES.has(code)) {
    return new AppError('EBAY_RATE_LIMIT', 'eBay rate limit reached', { cause: error });
  }
  return fromEbayError(error);
};

const callTrading = async <T>(client: EbayApiClient, call: () => Promise<T>): Promise<T> => {
  if (client.config.siteId === undefined) {
    throw new AppError(
      'INTERNAL_ERROR',
      `Marketplace ${client.config.marketplaceId} is not supported by the Trading API`,
    );
  }
  try {
    return await call();
  } catch (error) {
    throw fromTradingError(error);
  }
};

const required = (value: string | undefined, what: string): string => {
  if (!value) throw invalidResponse(`listing without ${what}`);
  return value;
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

/** Missing required fields reject the whole answer: a Listing never holds placeholders. */
const toListing = (
  item: TradingItem,
  quantity: number,
  quantitySold: number,
  status: Listing['status'],
): Listing => ({
  id: required(item.ItemID, 'id'),
  title: required(item.Title, 'title'),
  price: {
    amount: required(item.SellingStatus?.CurrentPrice?.value, 'price'),
    currency: required(item.SellingStatus?.CurrentPrice?.currencyID, 'currency'),
  },
  quantity,
  quantitySold,
  url: required(item.ListingDetails?.ViewItemURL, 'url'),
  imageUrl: item.PictureDetails?.GalleryURL ?? null,
  status,
});

const quantitySoldOf = (item: TradingItem): number =>
  count(item.SellingStatus?.QuantitySold ?? '0', 'quantity sold');

const toActiveListing = (item: TradingItem): Listing =>
  toListing(item, count(item.QuantityAvailable, 'quantity'), quantitySoldOf(item), 'ACTIVE');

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
    items: (activeList?.ItemArray?.Item ?? []).map(toActiveListing),
    total: Number(activeList?.PaginationResult?.TotalNumberOfEntries ?? 0),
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
): Promise<Listing> {
  const data = await callTrading(client, async (): Promise<GetItemResponse> => {
    try {
      // ebay-api types numbers, but STRING_VALUES keeps every value a string.
      return (await client.trading.GetItem(
        { ItemID: itemId },
        STRING_VALUES,
      )) as unknown as GetItemResponse;
    } catch (error) {
      if (tradingErrorCode(error) === ITEM_NOT_FOUND_CODE) throw listingNotFound();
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
  const quantitySold = quantitySoldOf(item);
  const quantity = count(item.Quantity, 'quantity') - quantitySold;
  return toListing(item, quantity, quantitySold, status);
}
