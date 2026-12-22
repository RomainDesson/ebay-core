import type { Feedback } from '../../contract';
import { AppError } from '../../errors';
import { type EbayApiClient, invalidResponse, required } from '../ebayApi';
import { fromEbayError } from '../ebayErrors';
import { asArray, callTrading, count } from '../ebayListings';
import { decodeXmlText } from '../xmlText';

/** One page of feedback; `type` filters on the rating, `since` keeps the feedback left from then on. */
export type FeedbackQuery = {
  page: number;
  pageSize: number;
  type?: Feedback['type'];
  since?: string;
};

/** Parsed XML (values kept as strings); ebay-api always gives arrays under `*Array` tags. */
type TradingFeedback = {
  FeedbackID?: string;
  CommentingUser?: string;
  /** Raw text (stop node), decoded once by the gateway. */
  CommentText?: string;
  CommentTime?: string;
  CommentType?: string;
  ItemID?: string;
  TransactionID?: string;
  ItemTitle?: string;
};

type GetFeedbackResponse = {
  FeedbackDetailArray?: { FeedbackDetail?: TradingFeedback[] };
  PaginationResult?: { TotalNumberOfEntries?: string };
};

type GetOrdersResponse = {
  OrderArray?: {
    Order?: Array<{
      OrderID?: string;
      TransactionArray?: { Transaction?: Array<{ OrderLineItemID?: string }> };
    }>;
  };
};

// Strings only; the comment is left raw and decoded once by the gateway (decodeXmlText).
const FEEDBACK_VALUES = {
  parseOptions: { parseTagValue: false, parseAttributeValue: false, stopNodes: ['*.CommentText'] },
};
const STRING_VALUES = { parseOptions: { parseTagValue: false, parseAttributeValue: false } };

const COMMENT_TYPES: Record<Feedback['type'], string> = {
  positive: 'Positive',
  neutral: 'Neutral',
  negative: 'Negative',
};

const TYPES_BY_COMMENT_TYPE: ReadonlyMap<string | undefined, Feedback['type']> = new Map(
  Object.entries(COMMENT_TYPES).map(([type, commentType]) => [
    commentType,
    type as Feedback['type'],
  ]),
);

/** With `since`: eBay pages of 200, at most 10 (2,000 feedback entries). */
const SINCE_PAGE_SIZE = 200;
const SINCE_MAX_PAGES = 10;
/** GetOrders takes at most 20 ids in OrderIDArray. */
const ORDER_IDS_PER_CALL = 20;
const ORDER_ID = /^\d{2}-\d{5}-\d{5}$/;
// Only the ids: no address nor e-mail is read from eBay.
const ORDER_ID_SELECTORS = [
  'OrderArray.Order.OrderID',
  'OrderArray.Order.TransactionArray.Transaction.OrderLineItemID',
];

/** A feedback without its order id yet, and its eBay line (ItemID-TransactionID). */
type Entry = { feedback: Omit<Feedback, 'orderId'>; line: string };

const dateOf = (value: string | undefined): string => {
  const time = Date.parse(required(value, 'feedback time'));
  if (Number.isNaN(time)) throw invalidResponse('feedback time invalid');
  return new Date(time).toISOString();
};

/** Null for a rating other than the three (e.g. withdrawn): such an entry is ignored. */
const toEntry = (raw: TradingFeedback): Entry | null => {
  const type = TYPES_BY_COMMENT_TYPE.get(raw.CommentType);
  if (type === undefined) return null;
  const itemId = required(raw.ItemID, 'feedback item id');
  const lineItemId = required(raw.TransactionID, 'feedback transaction id');
  return {
    feedback: {
      id: required(raw.FeedbackID, 'feedback id'),
      type,
      createdAt: dateOf(raw.CommentTime),
      author: { username: required(raw.CommentingUser, 'feedback author') },
      comment: required(decodeXmlText(raw.CommentText), 'feedback comment'),
      listing: {
        itemId,
        // eBay drops the title of feedback older than 90 days.
        title: raw.ItemTitle || null,
      },
      lineItemId,
    },
    line: `${itemId}-${lineItemId}`,
  };
};

const fetchFeedbackPage = async (
  client: EbayApiClient,
  type: Feedback['type'] | undefined,
  page: number,
  pageSize: number,
): Promise<{ entries: Entry[]; total: number }> => {
  const data = (await callTrading(client, () =>
    client.trading.GetFeedback(
      {
        // The token's seller: never a UserID.
        FeedbackType: 'FeedbackReceivedAsSeller',
        DetailLevel: 'ReturnAll',
        ...(type === undefined ? {} : { CommentType: COMMENT_TYPES[type] }),
        Pagination: { EntriesPerPage: pageSize, PageNumber: page },
      },
      FEEDBACK_VALUES,
    ),
  )) as unknown as GetFeedbackResponse;
  const entries = asArray(data.FeedbackDetailArray?.FeedbackDetail)
    .map(toEntry)
    .filter((entry): entry is Entry => entry !== null);
  return { entries, total: count(data.PaginationResult?.TotalNumberOfEntries, 'feedback total') };
};

/** Reads eBay by 200 from the newest and stops at the first entry older than `since`. */
const fetchSince = async (
  client: EbayApiClient,
  type: Feedback['type'] | undefined,
  since: string,
): Promise<Entry[]> => {
  const from = Date.parse(since);
  const kept: Entry[] = [];
  for (let page = 1; ; page += 1) {
    if (page > SINCE_MAX_PAGES) {
      const limit = SINCE_MAX_PAGES * SINCE_PAGE_SIZE;
      throw new AppError(
        'FEEDBACK_SEARCH_TOO_LARGE',
        `Too much feedback to read (over ${limit}): use a later since`,
        { details: { limit } },
      );
    }
    const { entries, total } = await fetchFeedbackPage(client, type, page, SINCE_PAGE_SIZE);
    const recent = entries.filter((entry) => Date.parse(entry.feedback.createdAt) >= from);
    kept.push(...recent);
    if (recent.length < entries.length || page * SINCE_PAGE_SIZE >= total) return kept;
  }
};

/** Order id of each line (Trading GetOrders, 20 lines per call); old format or unknown line: none. */
const fetchOrderIds = async (
  client: EbayApiClient,
  lines: string[],
): Promise<Map<string | undefined, string>> => {
  const batches = Array.from({ length: Math.ceil(lines.length / ORDER_IDS_PER_CALL) }, (_, index) =>
    lines.slice(index * ORDER_IDS_PER_CALL, (index + 1) * ORDER_IDS_PER_CALL),
  );
  const answers = await Promise.all(
    batches.map((batch) =>
      callTrading(client, async () => {
        try {
          return (await client.trading.GetOrders(
            { OrderIDArray: { OrderID: batch }, OutputSelector: ORDER_ID_SELECTORS },
            STRING_VALUES,
          )) as GetOrdersResponse;
        } catch (error) {
          // A refused lookup leaves these order ids null; quota, token and outages still go up.
          if (fromEbayError(error).code === 'EBAY_REQUEST_REJECTED') return {};
          throw error;
        }
      }),
    ),
  );
  return new Map(
    answers.flatMap((answer) =>
      asArray(answer.OrderArray?.Order).flatMap((order) => {
        const orderId = required(order.OrderID, 'order id');
        return ORDER_ID.test(orderId)
          ? asArray(order.TransactionArray?.Transaction).map(
              (transaction) => [transaction.OrderLineItemID, orderId] as const,
            )
          : [];
      }),
    ),
  );
};

/**
 * Feedback received by the token's seller (Trading GetFeedback), newest first, with the order id
 * of each line. Without `since`, eBay's page; with it, the gateway paginates.
 */
export async function fetchFeedback(
  client: EbayApiClient,
  { page, pageSize, type, since }: FeedbackQuery,
): Promise<{ items: Feedback[]; total: number }> {
  let entries: Entry[];
  let total: number;
  if (since === undefined) {
    ({ entries, total } = await fetchFeedbackPage(client, type, page, pageSize));
  } else {
    const kept = await fetchSince(client, type, since);
    const offset = (page - 1) * pageSize;
    entries = kept.slice(offset, offset + pageSize);
    total = kept.length;
  }
  if (entries.length === 0) return { items: [], total };
  const orderIds = await fetchOrderIds(
    client,
    entries.map((entry) => entry.line),
  );
  return {
    items: entries.map(({ feedback, line }) => ({
      ...feedback,
      orderId: orderIds.get(line) ?? null,
    })),
    total,
  };
}
