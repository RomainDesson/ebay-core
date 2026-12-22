import request from 'supertest';
import { createEbayClientFactory, createEbayGateway, type EbayHttpRequest } from '../../ebay';
import { toLogSafe } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { AccountService } from '../../services/accountService';
import { FeedbackService } from '../../services/feedbackService';
import { createOAuthStateSigner } from '../../services/oauthState';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { EBAY_CONFIG, httpConfig } from '../../testing/fixtures';
import { createApp } from '.';

const API_KEY = 'feedback-test-gateway-api-key-0123456789';
const AUTH = { Authorization: `Bearer ${API_KEY}` };
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';

const HTTP = httpConfig(API_KEY);

/** The account has no scope that feedback would need: none is required. */
const connectedAccount = (status: Account['status'] = 'CONNECTED'): Account => ({
  id: ACCOUNT_ID,
  label: 'Shop',
  status,
  ebayUserId: 'ebay-user-1',
  marketplaceId: 'EBAY_FR',
  scopes: ['scope/a'],
  createdAt: new Date('2026-12-03T10:00:00Z'),
});

const HOUR = 60 * 60 * 1000;
const NEWEST = Date.parse('2026-06-01T12:00:00.000Z');
/** Feedback n (1 = the newest) is left n hours before the newest one. */
const timeOf = (n: number) => new Date(NEWEST - (n - 1) * HOUR).toISOString();
const pad = (n: number) => String(n).padStart(5, '0');
const itemIdOf = (n: number) => `11055${pad(n)}`;
const transactionIdOf = (n: number) => `55${pad(n)}`;
const lineItemIdOf = (n: number) => `${itemIdOf(n)}-${transactionIdOf(n)}`;
const orderIdOf = (n: number) => `27-12345-${pad(n)}`;

const LEAK = 'LEAK-MARKER';

type Overrides = { type?: string; comment?: string; omit?: string };

/** One Feedback block as eBay sends it, with markers in every field the gateway must not expose. */
const entryXml = (n: number, { type = 'Positive', comment, omit }: Overrides = {}) => {
  const fields: Record<string, string> = {
    CommentingUser: `buyer_${n}`,
    CommentingUserScore: `${LEAK}-score`,
    CommentText: comment ?? `Great seller ${n}`,
    CommentTime: timeOf(n),
    CommentType: type,
    ItemID: itemIdOf(n),
    Role: 'Buyer',
    FeedbackID: `fb-${n}`,
    TransactionID: transactionIdOf(n),
    ItemTitle: `Lamp ${n}`,
    ItemPrice: `${LEAK}-price`,
    FeedbackResponse: `${LEAK}-response`,
    FeedbackRatingStar: `${LEAK}-star`,
  };
  const body = Object.entries(fields)
    .filter(([name]) => name !== omit)
    .map(([name, value]) => `<${name}>${value}</${name}>`)
    .join('');
  return `<FeedbackDetail>${body}</FeedbackDetail>`;
};

const expected = (n: number, orderId: string | null = orderIdOf(n)) => ({
  id: `fb-${n}`,
  type: 'positive',
  createdAt: timeOf(n),
  author: { username: `buyer_${n}` },
  comment: `Great seller ${n}`,
  listing: { itemId: itemIdOf(n), title: `Lamp ${n}` },
  lineItemId: transactionIdOf(n),
  orderId,
});

const feedbackResponse = (entries: string, total: number) =>
  `<?xml version="1.0" encoding="UTF-8"?><GetFeedbackResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack>${
    entries === '' ? '' : `<FeedbackDetailArray>${entries}</FeedbackDetailArray>`
  }<FeedbackDetailItemTotal>${total}</FeedbackDetailItemTotal><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>${total}</TotalNumberOfEntries></PaginationResult><FeedbackSummary>${LEAK}-summary</FeedbackSummary><FeedbackScore>${LEAK}-feedback-score</FeedbackScore></GetFeedbackResponse>`;

const ordersResponse = (lines: Array<{ lineItemId: string; orderId: string }>) =>
  `<?xml version="1.0" encoding="UTF-8"?><GetOrdersResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><OrderArray>${lines
    .map(
      ({ lineItemId, orderId }) =>
        `<Order><OrderID>${orderId}</OrderID><TransactionArray><Transaction><OrderLineItemID>${lineItemId}</OrderLineItemID><TransactionID>${lineItemId.split('-')[1]}</TransactionID><Item><ItemID>${lineItemId.split('-')[0]}</ItemID></Item></Transaction></TransactionArray></Order>`,
    )
    .join('')}</OrderArray></GetOrdersResponse>`;

const tradingFailure = (code: string, root: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><${root} xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors></${root}>`;

type Call = { name: string; body: string };

/** Real feedback service and eBay layer in the real app; only the stores and the HTTP layer are fake. */
const setup = (account: Account | null) => {
  const fakeHttp = {
    instance: {},
    get: jest.fn().mockRejectedValue(new Error('unexpected get')),
    post: jest.fn().mockRejectedValue(new Error('unexpected post')),
    postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
    put: jest.fn().mockRejectedValue(new Error('unexpected put')),
    delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
  };
  const ebayRequest = fakeHttp as typeof fakeHttp & EbayHttpRequest;
  const accountStore = {
    get: jest.fn().mockResolvedValue(account),
    markNeedsReauth: jest.fn(),
  } as unknown as jest.Mocked<AccountStore>;
  const tokenStore: jest.Mocked<TokenStore> = {
    get: jest.fn().mockResolvedValue({
      accessToken: 'access-token',
      accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      refreshToken: 'refresh-token',
      refreshTokenExpiresAt: null,
    }),
    replace: jest.fn(),
  };
  const ebay = createEbayGateway({
    clients: createEbayClientFactory({
      config: EBAY_CONFIG,
      tokenStore,
      accountStore,
      request: ebayRequest,
    }),
  });
  const app = createApp({
    services: {
      accountService: new AccountService({
        returnUrls: [],
        accountStore,
        ebay,
        oauthClient: {
          scopes: [],
          authorizationUrl: jest.fn(),
          exchangeCode: jest.fn(),
          fetchUserId: jest.fn(),
        },
        stateSigner: createOAuthStateSigner('feedback-test-state-secret-0123456789abcdef'),
        marketplaceId: 'EBAY_FR',
      }),
      listingService: { listListings: jest.fn() } as never,
      orderService: { listOrders: jest.fn() } as never,
      feedbackService: new FeedbackService({ ebay }),
    },
    http: HTTP,
    logSerializer: toLogSafe,
    logger: makeTestLogger().logger,
  });
  return { app, ebayRequest };
};

/** Consumer-facing feedback list: GET /accounts/:id/feedback, eBay answering GetFeedback and GetOrders. */
class FeedbackPage {
  readonly ebayRequest: ReturnType<typeof setup>['ebayRequest'];
  private readonly app: ReturnType<typeof setup>['app'];
  /** Line items (ItemID-TransactionID) for which GetOrders finds no order. */
  unknownLines = new Set<string>();
  /** Order id eBay answers for a line item, when not the new format. */
  orderIdFor = (n: number): string => orderIdOf(n);

  constructor(account: Account | null = connectedAccount()) {
    const { app, ebayRequest } = setup(account);
    this.app = app;
    this.ebayRequest = ebayRequest;
  }

  /** eBay holds `total` feedbacks (1 = newest), `entry` builds the XML of each; it pages like eBay. */
  ebayHolds(total: number, entry: (n: number) => string = entryXml) {
    this.ebayRequest.post.mockImplementation(
      async (_url: string, body: string, options?: { headers?: Record<string, unknown> }) => {
        const name = String(options?.headers?.['X-EBAY-API-CALL-NAME']);
        if (name === 'GetFeedback') {
          const perPage = Number(/<EntriesPerPage>\s*(\d+)/.exec(body)?.[1] ?? 25);
          const pageNumber = Number(/<PageNumber>\s*(\d+)/.exec(body)?.[1] ?? 1);
          const first = (pageNumber - 1) * perPage + 1;
          const last = Math.min(total, first + perPage - 1);
          const xml = Array.from({ length: Math.max(0, last - first + 1) }, (_, i) =>
            entry(first + i),
          ).join('');
          return { data: feedbackResponse(xml, total) };
        }
        if (name === 'GetOrders') {
          const asked = [...body.matchAll(/<OrderID>\s*([^<\s]+)\s*<\/OrderID>/g)].map((m) => m[1]);
          const lines = asked
            .filter((lineItemId) => !this.unknownLines.has(lineItemId))
            .map((lineItemId) => {
              const n = Number(lineItemId.split('-')[0].slice(5));
              return { lineItemId, orderId: this.orderIdFor(n) };
            });
          return { data: ordersResponse(lines) };
        }
        throw new Error(`unexpected Trading call ${name}`);
      },
    );
  }

  get(query = '', id = ACCOUNT_ID) {
    return request(this.app).get(`/accounts/${id}/feedback${query}`).set(AUTH);
  }

  /** The Trading calls eBay received, with their XML body. */
  get calls(): Call[] {
    return this.ebayRequest.post.mock.calls.map(([, body, options]) => ({
      name: String(
        (options as { headers?: Record<string, unknown> } | undefined)?.headers?.[
          'X-EBAY-API-CALL-NAME'
        ],
      ),
      body: String(body),
    }));
  }

  callsOf(name: string): Call[] {
    return this.calls.filter((call) => call.name === name);
  }
}

describe('GET /accounts/:id/feedback', () => {
  describe('feedback received', () => {
    it('should return the feedback in the Feedback format, with the order id of each line, and ask eBay for the token seller only', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(3);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: [expected(1), expected(2), expected(3)],
        page: 1,
        pageSize: 25,
        total: 3,
      });
      const [call] = page.callsOf('GetFeedback');
      expect(call.body).toMatch(/<FeedbackType>\s*FeedbackReceivedAsSeller\s*<\/FeedbackType>/);
      expect(call.body).toMatch(/<DetailLevel>\s*ReturnAll\s*<\/DetailLevel>/);
      expect(call.body).not.toContain('<UserID>');
      expect(call.body).toMatch(/<PageNumber>\s*1\s*<\/PageNumber>/);
      expect(call.body).toMatch(/<EntriesPerPage>\s*25\s*<\/EntriesPerPage>/);
    });

    it('should send the requested page and page size to eBay and keep its total', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(30);

      // When
      const res = await page.get('?page=2&pageSize=10');

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items.map((entry: { id: string }) => entry.id)).toEqual(
        Array.from({ length: 10 }, (_, i) => `fb-${11 + i}`),
      );
      expect(res.body).toMatchObject({ page: 2, pageSize: 10, total: 30 });
      const [call] = page.callsOf('GetFeedback');
      expect(call.body).toMatch(/<PageNumber>\s*2\s*<\/PageNumber>/);
      expect(call.body).toMatch(/<EntriesPerPage>\s*10\s*<\/EntriesPerPage>/);
    });

    it('should return a single feedback in an array', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(1);

      // When
      const res = await page.get();

      // Then
      expect(res.body).toEqual({ items: [expected(1)], page: 1, pageSize: 25, total: 1 });
    });

    it('should answer a null listing title, without failing, when eBay sends no ItemTitle', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(1, (n) => entryXml(n, { omit: 'ItemTitle' }));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0].listing).toEqual({ itemId: itemIdOf(1), title: null });
    });

    it('should decode the comment once', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(1, (n) => entryXml(n, { comment: 'a &amp;lt;b&amp;gt; &amp; c' }));

      // When
      const res = await page.get();

      // Then
      expect(res.body.items[0].comment).toBe('a &lt;b&gt; & c');
    });

    it('should expose neutral and negative feedback with their type', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(3, (n) => entryXml(n, { type: ['Positive', 'Neutral', 'Negative'][n - 1] }));

      // When
      const res = await page.get();

      // Then
      expect(res.body.items.map((entry: { type: string }) => entry.type)).toEqual([
        'positive',
        'neutral',
        'negative',
      ]);
    });

    it('should ignore an entry whose type is none of the three ratings, without error', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(3, (n) => entryXml(n, { type: n === 2 ? 'Withdrawn' : 'Positive' }));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items.map((entry: { id: string }) => entry.id)).toEqual(['fb-1', 'fb-3']);
    });

    it('should work for an account without any special scope', async () => {
      // Given
      const page = new FeedbackPage(connectedAccount());
      page.ebayHolds(1);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
    });

    it('should not expose the score, price, response, rating star, summary nor feedback score of eBay', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(2);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.text).not.toContain(LEAK);
      expect(Object.keys(res.body.items[0]).sort()).toEqual(
        ['author', 'comment', 'createdAt', 'id', 'lineItemId', 'listing', 'orderId', 'type'].sort(),
      );
    });
  });

  describe('type filter', () => {
    it.each([
      ['positive', 'Positive'],
      ['neutral', 'Neutral'],
      ['negative', 'Negative'],
    ])('should ask eBay for the %s feedback only', async (type, commentType) => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(1);

      // When
      const res = await page.get(`?type=${type}`);

      // Then
      expect(res.status).toBe(200);
      expect(page.callsOf('GetFeedback')[0].body).toMatch(
        new RegExp(`<CommentType>\\s*${commentType}\\s*</CommentType>`),
      );
    });

    it('should send no CommentType without the filter', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(1);

      // When
      await page.get();

      // Then
      expect(page.callsOf('GetFeedback')[0].body).not.toContain('<CommentType>');
    });
  });

  describe('order of each feedback', () => {
    it('should read the orders with one GetOrders carrying the line items of the page', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(3);

      // When
      await page.get();

      // Then
      const orders = page.callsOf('GetOrders');
      expect(orders).toHaveLength(1);
      for (const n of [1, 2, 3]) {
        expect(orders[0].body).toMatch(new RegExp(`<OrderID>\\s*${lineItemIdOf(n)}\\s*</OrderID>`));
      }
    });

    it('should read the orders in batches of 20 line items and find the order of each', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(25);

      // When
      const res = await page.get();

      // Then
      const orders = page.callsOf('GetOrders');
      const idsOf = (body: string) => [...body.matchAll(/<OrderID>\s*([^<\s]+)\s*<\/OrderID>/g)];
      expect(orders.map(({ body }) => idsOf(body).length)).toEqual([20, 5]);
      expect(res.body.items.map((entry: { orderId: string }) => entry.orderId)).toEqual(
        Array.from({ length: 25 }, (_, i) => orderIdOf(i + 1)),
      );
    });

    it('should answer a null orderId for a line eBay does not find, and keep the others', async () => {
      // Given
      const page = new FeedbackPage();
      page.unknownLines.add(lineItemIdOf(2));
      page.ebayHolds(3);

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([expected(1), expected(2, null), expected(3)]);
    });

    it('should ask eBay for the order and line item ids only, with an OutputSelector', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(2);

      // When
      await page.get();

      // Then
      const [call] = page.callsOf('GetOrders');
      for (const selector of [
        'OrderArray.Order.OrderID',
        'OrderArray.Order.TransactionArray.Transaction.OrderLineItemID',
      ]) {
        expect(call.body).toMatch(
          new RegExp(`<OutputSelector>\\s*${selector.replaceAll('.', '\\.')}\\s*</OutputSelector>`),
        );
      }
    });

    it('should answer the page with null order ids when GetOrders fails', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(3);
      const answer = page.ebayRequest.post.getMockImplementation();
      page.ebayRequest.post.mockImplementation(async (url, body, options) =>
        options?.headers?.['X-EBAY-API-CALL-NAME'] === 'GetOrders'
          ? { data: tradingFailure('10007', 'GetOrdersResponse') }
          : answer?.(url, body, options),
      );

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([expected(1, null), expected(2, null), expected(3, null)]);
      expect(res.text).not.toContain('secret-ebay-message');
    });

    it('should keep the orders eBay finds when it answers a Warning for an unknown line', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(3);
      const answer = page.ebayRequest.post.getMockImplementation();
      page.ebayRequest.post.mockImplementation(async (url, body, options) => {
        if (options?.headers?.['X-EBAY-API-CALL-NAME'] !== 'GetOrders') {
          return answer?.(url, body, options);
        }
        const found = ordersResponse(
          [1, 3].map((n) => ({
            lineItemId: lineItemIdOf(n),
            orderId: orderIdOf(n),
          })),
        ).replace(
          '<Ack>Success</Ack>',
          '<Ack>Warning</Ack><Errors><ShortMessage>secret-ebay-message</ShortMessage><ErrorCode>2191641</ErrorCode><SeverityCode>Warning</SeverityCode></Errors>',
        );
        return { data: found };
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([expected(1), expected(2, null), expected(3)]);
    });

    it('should answer 429 EBAY_RATE_LIMIT when the Trading quota is exhausted on GetOrders', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(2);
      const answer = page.ebayRequest.post.getMockImplementation();
      page.ebayRequest.post.mockImplementation(async (url, body, options) =>
        options?.headers?.['X-EBAY-API-CALL-NAME'] === 'GetOrders'
          ? { data: tradingFailure('518', 'GetOrdersResponse') }
          : answer?.(url, body, options),
      );

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('EBAY_RATE_LIMIT');
    });

    it('should answer a null orderId when eBay gives the old order format', async () => {
      // Given
      const page = new FeedbackPage();
      page.orderIdFor = lineItemIdOf;
      page.ebayHolds(1);

      // When
      const res = await page.get();

      // Then
      expect(res.body.items[0].orderId).toBeNull();
    });

    it('should not call GetOrders for an empty page', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(0);

      // When
      const res = await page.get();

      // Then
      expect(res.body).toEqual({ items: [], page: 1, pageSize: 25, total: 0 });
      expect(page.callsOf('GetOrders')).toHaveLength(0);
    });
  });

  describe('since filter', () => {
    it('should keep the entries up to since included, and stop reading eBay after the first page that reaches it', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(250);

      // When
      const res = await page.get(`?since=${timeOf(120)}&pageSize=10`);

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ page: 1, pageSize: 10, total: 120 });
      expect(res.body.items).toHaveLength(10);
      expect(res.body.items[0].id).toBe('fb-1');
      const reads = page.callsOf('GetFeedback');
      expect(reads).toHaveLength(1);
      expect(reads[0].body).toMatch(/<EntriesPerPage>\s*200\s*<\/EntriesPerPage>/);
      expect(reads[0].body).toMatch(/<PageNumber>\s*1\s*<\/PageNumber>/);
    });

    it('should read the eBay pages by 200 in turn and paginate itself', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(260);

      // When
      const res = await page.get(`?since=${timeOf(230)}&page=23&pageSize=10`);

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ page: 23, pageSize: 10, total: 230 });
      expect(res.body.items.map((entry: { id: string }) => entry.id)).toEqual(
        Array.from({ length: 10 }, (_, i) => `fb-${221 + i}`),
      );
      const reads = page.callsOf('GetFeedback');
      expect(reads).toHaveLength(2);
      expect(reads[1].body).toMatch(/<PageNumber>\s*2\s*<\/PageNumber>/);
      expect(page.callsOf('GetOrders')).toHaveLength(1);
    });

    it('should answer an empty page, without GetOrders, past the last entry', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(50);

      // When
      const res = await page.get(`?since=${timeOf(5)}&page=2&pageSize=10`);

      // Then
      expect(res.body).toEqual({ items: [], page: 2, pageSize: 10, total: 5 });
      expect(page.callsOf('GetOrders')).toHaveLength(0);
    });

    it('should answer an empty page when nothing is recent enough', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(5);

      // When
      const res = await page.get('?since=2026-06-02T00:00:00Z');

      // Then
      expect(res.body).toEqual({ items: [], page: 1, pageSize: 25, total: 0 });
    });

    it('should answer 422 FEEDBACK_SEARCH_TOO_LARGE with the limit when the bound of eBay pages is passed', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(2100);

      // When
      const res = await page.get('?since=2020-01-01T00:00:00Z');

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('FEEDBACK_SEARCH_TOO_LARGE');
      expect(res.body.error.details.limit).toEqual(expect.any(Number));
      expect(page.callsOf('GetOrders')).toHaveLength(0);
    });
  });

  describe('invalid query', () => {
    it.each([
      ['an unknown type', '?type=great'],
      ['a type in the eBay case', '?type=Positive'],
      ['a since that is not a date', '?since=yesterday'],
      ['a since in the future', '?since=2999-01-01T00:00:00Z'],
      ['an unknown key', '?status=positive'],
      ['a page of 0', '?page=0'],
      ['a page size of 101', '?pageSize=101'],
    ])(
      'should answer 400 VALIDATION_ERROR, without calling eBay, for %s',
      async (_label, query) => {
        // Given
        const page = new FeedbackPage();
        page.ebayHolds(1);

        // When
        const res = await page.get(query);

        // Then
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(page.ebayRequest.post).not.toHaveBeenCalled();
      },
    );
  });

  describe('account', () => {
    it.each([
      ['a non-UUID id', connectedAccount(), 'not-a-uuid'],
      ['an unknown id', null, ACCOUNT_ID],
    ])('should answer 404 NOT_FOUND for %s, without calling eBay', async (_label, account, id) => {
      // Given
      const page = new FeedbackPage(account);
      page.ebayHolds(1);

      // When
      const res = await page.get('', id);

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayRequest.post).not.toHaveBeenCalled();
    });

    it.each(['PENDING', 'NEEDS_REAUTH'] as const)(
      'should answer 409 EBAY_AUTH_REQUIRED for a %s account, without calling eBay',
      async (status) => {
        // Given
        const page = new FeedbackPage(connectedAccount(status));
        page.ebayHolds(1);

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('EBAY_AUTH_REQUIRED');
        expect(page.ebayRequest.post).not.toHaveBeenCalled();
      },
    );
  });

  describe('eBay errors', () => {
    it('should answer 429 EBAY_RATE_LIMIT when the Trading quota is exhausted', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayRequest.post.mockResolvedValue({
        data: tradingFailure('518', 'GetFeedbackResponse'),
      });

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('EBAY_RATE_LIMIT');
      expect(res.text).not.toContain('secret-ebay-message');
    });

    it.each([['FeedbackID'], ['CommentingUser'], ['CommentTime'], ['ItemID'], ['TransactionID']])(
      'should answer 502 EBAY_API_ERROR when %s is missing',
      async (omit) => {
        // Given
        const page = new FeedbackPage();
        page.ebayHolds(1, (n) => entryXml(n, { omit }));

        // When
        const res = await page.get();

        // Then
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('EBAY_API_ERROR');
      },
    );

    it('should answer 502 EBAY_API_ERROR when CommentTime is not a date', async () => {
      // Given
      const page = new FeedbackPage();
      page.ebayHolds(1, (n) => entryXml(n).replace(timeOf(n), 'not-a-date'));

      // When
      const res = await page.get();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });
});
