import { AppError } from '../../errors';
import { type EbayApiClient, invalidResponse } from '../ebayApi';
import { fromEbayError } from '../ebayErrors';

/** An active listing, in the gateway's own format. */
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
  status: 'ACTIVE';
}

export interface ListingPagination {
  page: number;
  pageSize: number;
}

/** Parsed XML (values kept as strings); ebay-api always gives arrays under `*Array` tags. */
interface TradingItem {
  ItemID?: string;
  Title?: string;
  QuantityAvailable?: string;
  SellingStatus?: { CurrentPrice?: { value?: string; currencyID?: string }; QuantitySold?: string };
  ListingDetails?: { ViewItemURL?: string };
  PictureDetails?: { GalleryURL?: string };
}

interface GetMyeBaySellingResponse {
  ActiveList?: {
    ItemArray?: { Item?: TradingItem[] };
    PaginationResult?: { TotalNumberOfEntries?: string };
  };
}

// Strings only: the default parser turns "12.50" into 12.5.
const STRING_VALUES = { parseOptions: { parseTagValue: false, parseAttributeValue: false } };

const toListing = (item: TradingItem): Listing => {
  if (!item.ItemID) throw invalidResponse('listing without id');
  return {
    id: item.ItemID,
    title: String(item.Title),
    price: {
      amount: String(item.SellingStatus?.CurrentPrice?.value),
      currency: String(item.SellingStatus?.CurrentPrice?.currencyID),
    },
    quantity: Number(item.QuantityAvailable),
    quantitySold: Number(item.SellingStatus?.QuantitySold ?? 0),
    url: String(item.ListingDetails?.ViewItemURL),
    imageUrl: item.PictureDetails?.GalleryURL ?? null,
    status: 'ACTIVE',
  };
};

/** Active listings of the client's seller (Trading GetMyeBaySelling), one page. */
export async function fetchActiveListings(
  client: EbayApiClient,
  { page, pageSize }: ListingPagination,
): Promise<{ items: Listing[]; total: number }> {
  if (client.config.siteId === undefined) {
    throw new AppError(
      'INTERNAL_ERROR',
      `Marketplace ${client.config.marketplaceId} is not supported by the Trading API`,
    );
  }
  let data: GetMyeBaySellingResponse;
  try {
    data = await client.trading.GetMyeBaySelling(
      { ActiveList: { Include: true, Pagination: { EntriesPerPage: pageSize, PageNumber: page } } },
      STRING_VALUES,
    );
  } catch (error) {
    throw fromEbayError(error);
  }
  const activeList = data.ActiveList;
  return {
    items: (activeList?.ItemArray?.Item ?? []).map(toListing),
    total: Number(activeList?.PaginationResult?.TotalNumberOfEntries ?? 0),
  };
}
