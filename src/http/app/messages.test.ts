import { AxiosError, AxiosHeaders, CanceledError, type InternalAxiosRequestConfig } from 'axios';
import request from 'supertest';
import {
  createEbayClientFactory,
  createEbayGateway,
  type EbayHttpRequest,
  redactEbayError,
} from '../../ebay';
import { FULFILLMENT_SCOPE } from '../../ebay/scopes';
import { createLogSerializer } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { IdempotencyGuard } from '../../services/idempotency';
import { OrderService } from '../../services/orderService';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { EBAY_CONFIG, httpConfig } from '../../testing/fixtures';
import { createInMemoryIdempotencyStore } from '../../testing/inMemoryIdempotencyStore';
import { createApp } from '.';

const API_KEY = 'messages-test-gateway-api-key-0123456789';
const MESSAGE_SCOPE = 'https://api.ebay.com/oauth/api_scope/commerce.message';
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_ID = '27-12345-67890';
const SEND_URL = 'https://api.sandbox.ebay.com/commerce/message/v1/send_message';
const PRODUCTION_SEND_URL = 'https://api.ebay.com/commerce/message/v1/send_message';
const SELLER = 'seller_shop';
const BUYER = 'BUYER_MARKER_jdoe';
const TEXT = 'TEXT_MARKER Bonjour, votre colis est parti.';
const EBAY_MESSAGE = 'EBAY_MESSAGE_MARKER';
const BODY = { orderId: ORDER_ID, text: TEXT };
const KEY = 'message-key-1';

const ORDER = {
  orderId: ORDER_ID,
  sellerId: SELLER,
  creationDate: '2026-11-02T10:15:30.000Z',
  orderFulfillmentStatus: 'FULFILLED',
  orderPaymentStatus: 'PAID',
  buyer: { username: BUYER },
  pricingSummary: { total: { value: '25.00', currency: 'EUR' } },
  lineItems: [
    {
      lineItemId: 'L1',
      legacyItemId: '110553212345',
      title: 'Lampe ancienne',
      quantity: 1,
      lineItemCost: { value: '25.00', currency: 'EUR' },
    },
  ],
};

const httpError = (status?: number, errorId?: unknown, code = 'ERR_BAD_RESPONSE') => {
  const config = {
    method: 'post',
    url: SEND_URL,
    headers: new AxiosHeaders({ Authorization: 'Bearer access' }),
  } as InternalAxiosRequestConfig;
  const data = { errors: [{ errorId, message: EBAY_MESSAGE }] };
  const response =
    status === undefined ? undefined : { status, statusText: '', headers: {}, config, data };
  return new AxiosError('request failed', code, config, {}, response);
};

type Answer = { status: number; data: unknown };

const SENT: Answer = { status: 201, data: { messageId: 'm-1', messageBody: TEXT } };

interface Scenario {
  /** false: production configuration. */
  sandbox?: boolean;
  scopes?: string[];
  /** getOrder answers, in turn (the last one repeats). */
  orders?: (object | Error)[];
  /** send_message answers, in turn (the last one repeats). */
  sends?: (Answer | Error)[];
  refresh?: Error;
}

const inTurn = <T>(values: T[]) => {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
};

/**
 * POST /accounts/:id/messages on the real app, service and eBay layer; only the stores and the
 * HTTP layer under ebay-api are fake, so every request sent to eBay is counted.
 */
class MessagesPage {
  readonly ebayRequest;
  readonly tokenStore: jest.Mocked<TokenStore>;
  readonly idempotencyStore;
  readonly logger = makeTestLogger();
  private readonly app: ReturnType<typeof createApp>;
  private readonly sendUrl: string;

  constructor({
    sandbox = true,
    scopes = [FULFILLMENT_SCOPE, MESSAGE_SCOPE],
    orders = [ORDER],
    sends = [SENT],
    refresh,
  }: Scenario = {}) {
    this.sendUrl = sandbox ? SEND_URL : PRODUCTION_SEND_URL;
    const nextOrder = inTurn(orders);
    const nextSend = inTurn(sends);
    this.ebayRequest = {
      instance: {},
      get: jest.fn(async (url: string, _config?: unknown) => {
        if (url.includes('/identity/')) return { data: { userId: 'u', username: SELLER } };
        if (!url.includes('/sell/fulfillment/v1/order/')) throw new Error(`unexpected get ${url}`);
        const order = nextOrder();
        if (order instanceof Error) throw order;
        return { data: order };
      }),
      post: jest.fn(async (_url: string, _body?: unknown, _config?: unknown) => {
        const answer = nextSend();
        if (answer instanceof Error) throw answer;
        return answer;
      }),
      postForm: jest.fn(async (_url: string, _body?: unknown) => {
        if (refresh) throw refresh;
        return { data: { access_token: 'new-access', expires_in: 7200 } };
      }),
      put: jest.fn().mockRejectedValue(new Error('unexpected put')),
      delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
    };
    const account: Account = {
      id: ACCOUNT_ID,
      label: 'Shop',
      status: 'CONNECTED',
      ebayUserId: 'ebay-user-1',
      marketplaceId: 'EBAY_FR',
      scopes,
      createdAt: new Date('2026-12-03T10:00:00Z'),
    };
    const accountStore = {
      get: jest.fn(async () => account),
      markNeedsReauth: jest.fn(async () => true),
    } as unknown as AccountStore;
    this.tokenStore = {
      get: jest.fn().mockResolvedValue({
        accessToken: 'access',
        accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        refreshToken: 'refresh-token',
        refreshTokenExpiresAt: null,
      }),
      replace: jest.fn().mockResolvedValue(true),
    };
    const ebay = createEbayGateway({
      clients: createEbayClientFactory({
        config: { ...EBAY_CONFIG, sandbox },
        tokenStore: this.tokenStore,
        accountStore,
        request: this.ebayRequest as unknown as EbayHttpRequest,
      }),
    });
    this.idempotencyStore = createInMemoryIdempotencyStore().store;
    this.app = createApp({
      services: {
        accountService: {} as never,
        listingService: {} as never,
        orderService: new OrderService({
          ebay,
          idempotency: new IdempotencyGuard({ store: this.idempotencyStore }),
        }),
        feedbackService: {} as never,
      },
      http: httpConfig(API_KEY),
      logSerializer: createLogSerializer([redactEbayError]),
      logger: this.logger.logger,
    });
  }

  /** `key: null`: no Idempotency-Key header. */
  async send(body: object = BODY, key: string | null = KEY) {
    const call = request(this.app)
      .post(`/accounts/${ACCOUNT_ID}/messages`)
      .set('Authorization', `Bearer ${API_KEY}`);
    if (key !== null) call.set('Idempotency-Key', key);
    return call.send(body);
  }

  /** Every send request; no other POST, PUT or DELETE may reach eBay. */
  sends() {
    expect(this.ebayRequest.put).not.toHaveBeenCalled();
    expect(this.ebayRequest.delete).not.toHaveBeenCalled();
    for (const [url] of this.ebayRequest.post.mock.calls) expect(url).toBe(this.sendUrl);
    return this.ebayRequest.post.mock.calls.map(([url, body, config]) => ({
      url,
      body: typeof body === 'string' ? JSON.parse(body) : body,
      config: config as {
        headers: Record<string, string>;
        timeout?: number;
        maxRedirects?: number;
      },
    }));
  }

  ebayCalls() {
    const { get, post, postForm, put, delete: remove } = this.ebayRequest;
    return [get, post, postForm, put, remove].flatMap((method) => method.mock.calls);
  }

  storedArguments() {
    const { reserve, complete, release } = this.idempotencyStore;
    return JSON.stringify([reserve, complete, release].map((method) => method.mock.calls));
  }
}

describe('POST /accounts/:id/messages', () => {
  describe('sending', () => {
    it('should answer 200 SENT and send the text once to the buyer of the order', async () => {
      // Given
      const page = new MessagesPage();

      // When
      const res = await page.send();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'SENT' });
      const sends = page.sends();
      expect(sends).toHaveLength(1);
      expect(sends[0].body).toEqual({ otherPartyUsername: BUYER, messageText: TEXT });
      expect(sends[0].config.headers.Authorization).toBe('Bearer access');
      expect(sends[0].config.timeout).toBe(30_000);
      expect(sends[0].config.maxRedirects).toBe(0);
    });

    it('should send to the production URL with a production configuration', async () => {
      // Given
      const page = new MessagesPage({ sandbox: false });

      // When
      const res = await page.send();

      // Then
      expect(res.status).toBe(200);
      expect(page.sends().map(({ url }) => url)).toEqual([PRODUCTION_SEND_URL]);
    });

    it('should count the 2000 characters after trimming, and send the trimmed text', async () => {
      // Given
      const page = new MessagesPage();
      const text = 'a'.repeat(2000);

      // When
      const res = await page.send({ orderId: ORDER_ID, text: `  ${text}\n ` });

      // Then
      expect(res.status).toBe(200);
      expect(page.sends().map(({ body }) => body.messageText)).toEqual([text]);
    });

    it.each([
      ['200 with a body', { status: 200, data: { messageId: 'm-1' } }],
      ['201 without a body', { status: 201, data: '' }],
      ['201 with an unreadable body', { status: 201, data: '<html>oops' }],
    ])('should treat eBay %s as sent', async (_name, answer) => {
      // Given
      const page = new MessagesPage({ sends: [answer] });

      // When
      const res = await page.send();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'SENT' });
      expect(page.sends()).toHaveLength(1);
    });
  });

  describe('validation', () => {
    it.each<[string, object, string | null]>([
      ['no Idempotency-Key', BODY, null],
      ['an Idempotency-Key of 256 characters', BODY, 'k'.repeat(256)],
      ['no orderId', { text: TEXT }, KEY],
      ['no text', { orderId: ORDER_ID }, KEY],
      ['a blank text', { orderId: ORDER_ID, text: ' \n ' }, KEY],
      ['a text of 2001 characters', { orderId: ORDER_ID, text: 'a'.repeat(2001) }, KEY],
      ['a text that is not a string', { orderId: ORDER_ID, text: 12 }, KEY],
      ['a conversationId', { ...BODY, conversationId: '123' }, KEY],
      ['a username', { ...BODY, username: 'someone' }, KEY],
      ['no Idempotency-Key and a link', { orderId: ORDER_ID, text: 'www.exemple.fr' }, null],
    ])('should answer 400 to %s without calling eBay', async (_name, body, key) => {
      // Given
      const page = new MessagesPage();

      // When
      const res = await page.send(body, key);

      // Then
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(page.ebayCalls()).toEqual([]);
      expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
    });

    it('should answer 404 to a malformed orderId without calling eBay', async () => {
      // Given
      const page = new MessagesPage();

      // When
      const res = await page.send({ orderId: '110553212345-5500001', text: TEXT });

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayCalls()).toEqual([]);
      expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
    });
  });

  describe('content', () => {
    it.each<[string, string[]]>([
      ['Voir http://exemple.test', ['LINK']],
      ['Voir HTTPS://EXEMPLE.TEST/page', ['LINK']],
      ['Voir www.exemple', ['LINK']],
      ['Voir exemple.fr', ['LINK']],
      ['Voir boutique.exemple.com/page', ['LINK']],
      ['Voir EXEMPLE.FR.', ['LINK']],
      ['Écrivez à nom@exemple.fr', ['EMAIL']],
      ['Écrivez à prénom.nom@courriel.exemple.test.', ['EMAIL']],
      ['<b>Merci</b>', ['HTML']],
      ['Première ligne<br/>seconde', ['HTML']],
      ['Merci <!-- note -->', ['HTML']],
      ['nom@exemple.fr ou exemple.fr', ['LINK', 'EMAIL']],
      ['<a href="https://exemple.test">nom@exemple.fr</a>', ['LINK', 'EMAIL', 'HTML']],
    ])('should refuse %j with %j, before any eBay call', async (text, reasons) => {
      // Given
      const page = new MessagesPage();

      // When
      const res = await page.send({ orderId: ORDER_ID, text });

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('MESSAGE_CONTENT_REJECTED');
      expect(res.body.error.details).toEqual({ reasons });
      expect(res.text).not.toContain('exemple');
      expect(res.text).not.toContain('Merci');
      expect(page.ebayCalls()).toEqual([]);
      expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
    });

    it.each([
      'Numéro de suivi : 6A12345678901',
      'Le prix est de 12.50 EUR.',
      'La pièce mesure 3.5 cm',
      'Cordialement, M.Dupont',
      'Colis parti.Merci pour votre achat',
      'Envoyé ce matin.De rien',
      'Merci <3',
      'Il faut que a < b et c > d',
      'Rendez-vous @ 10h',
    ])('should send %j as written', async (text) => {
      // Given
      const page = new MessagesPage();

      // When
      const res = await page.send({ orderId: ORDER_ID, text });

      // Then
      expect(res.status).toBe(200);
      expect(page.sends().map(({ body }) => body.messageText)).toEqual([text]);
    });
  });

  describe('before the send', () => {
    it('should check the content before the eBay scope', async () => {
      // Given
      const page = new MessagesPage({ scopes: [FULFILLMENT_SCOPE] });

      // When
      const res = await page.send({ orderId: ORDER_ID, text: 'www.exemple.fr' });

      // Then
      expect(res.body.error.code).toBe('MESSAGE_CONTENT_REJECTED');
    });

    it.each([
      ['commerce.message', [FULFILLMENT_SCOPE]],
      ['sell.fulfillment', [MESSAGE_SCOPE]],
    ])(
      'should answer 409 EBAY_SCOPE_MISSING without %s, before any read',
      async (_name, scopes) => {
        // Given
        const page = new MessagesPage({ scopes });

        // When
        const res = await page.send();

        // Then
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('EBAY_SCOPE_MISSING');
        expect(page.ebayCalls()).toEqual([]);
        expect(page.tokenStore.get).not.toHaveBeenCalled();
        expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
      },
    );

    it.each<[string, object | Error]>([
      ['unknown (404)', httpError(404)],
      ['unknown (400, errorId 32100)', httpError(400, 32100)],
      ['of another seller', { ...ORDER, sellerId: 'another_seller' }],
    ])('should answer 404 for an order %s and send nothing', async (_name, order) => {
      // Given
      const page = new MessagesPage({ orders: [order] });

      // When
      const res = await page.send();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain(BUYER);
      expect(page.sends()).toEqual([]);
      expect(page.idempotencyStore.reserve).not.toHaveBeenCalled();
    });

    it.each([
      [500, 502, 'EBAY_API_ERROR'],
      [429, 429, 'EBAY_RATE_LIMIT'],
    ])('should keep the key free when the order read answers %i', async (read, status, code) => {
      // Given
      const page = new MessagesPage({ orders: [httpError(read), ORDER] });

      // When
      const failed = await page.send();
      const reservedByFailure = page.idempotencyStore.reserve.mock.calls.length;
      const sentByFailure = page.sends().length;
      const retried = await page.send();

      // Then
      expect(failed.status).toBe(status);
      expect(failed.body.error.code).toBe(code);
      expect(reservedByFailure).toBe(0);
      expect(sentByFailure).toBe(0);
      expect(retried.status).toBe(200);
      expect(page.sends()).toHaveLength(1);
    });
  });

  describe('token refresh failing between the order read and the send', () => {
    const refreshFailure = (status: number, data: object) =>
      new AxiosError(
        'refused',
        'ERR_BAD_RESPONSE',
        undefined,
        {},
        {
          status,
          statusText: '',
          headers: {},
          config: { headers: new AxiosHeaders() },
          data,
        },
      );

    it.each([
      ['500', refreshFailure(500, {}), 'EBAY_API_ERROR'],
      ['invalid_grant', refreshFailure(400, { error: 'invalid_grant' }), 'EBAY_AUTH_REQUIRED'],
    ])(
      'should send nothing and free the key when the refresh answers %s',
      async (_name, failure, code) => {
        // Given: a token still valid for the order read, expired when the send loads it.
        const page = new MessagesPage();
        const tokens = (expiresInMs: number) => ({
          accessToken: 'access',
          accessTokenExpiresAt: new Date(Date.now() + expiresInMs),
          refreshToken: 'refresh-token',
          refreshTokenExpiresAt: null,
        });
        page.tokenStore.get
          .mockResolvedValueOnce(tokens(60 * 60 * 1000))
          .mockResolvedValueOnce(tokens(0))
          .mockResolvedValueOnce(tokens(0));
        page.ebayRequest.postForm.mockRejectedValueOnce(failure);

        // When
        const failed = await page.send();
        const sentByFailure = page.sends().length;
        const releasedByFailure = page.idempotencyStore.release.mock.calls.length;
        const retried = await page.send();

        // Then
        expect(page.ebayRequest.postForm).toHaveBeenCalledTimes(1);
        expect(failed.body.error.code).toBe(code);
        expect(sentByFailure).toBe(0);
        expect(releasedByFailure).toBe(1);
        expect(retried.status).toBe(200);
        expect(page.sends()).toHaveLength(1);
      },
    );
  });

  describe('refusal by eBay', () => {
    it.each([400, 403, 404, 422])(
      'should answer 422 EBAY_REQUEST_REJECTED to eBay %i and release the key',
      async (status) => {
        // Given
        const page = new MessagesPage({ sends: [httpError(status, 355006), SENT] });

        // When
        const refused = await page.send();
        const sentByRefusal = page.sends().length;
        const retried = await page.send();

        // Then
        expect(refused.status).toBe(422);
        expect(refused.body.error.code).toBe('EBAY_REQUEST_REJECTED');
        expect(refused.body.error.details).toEqual({ ebayErrorCode: 355006 });
        expect(sentByRefusal).toBe(1);
        expect(retried.status).toBe(200);
        expect(page.sends()).toHaveLength(2);
      },
    );

    it('should give no ebayErrorCode when eBay sends none', async () => {
      // Given
      const page = new MessagesPage({ sends: [httpError(400)] });

      // When
      const res = await page.send();

      // Then
      expect(res.body.error.code).toBe('EBAY_REQUEST_REJECTED');
      expect(res.body.error.details?.ebayErrorCode).toBeUndefined();
      expect(page.sends()).toHaveLength(1);
    });
  });

  describe('refusal with an unexpected errorId', () => {
    it.each<[string, unknown]>([
      ['null', null],
      ['an object', { id: 355006 }],
      ['an object that has no string form', { toString: null }],
    ])('should answer 422 without ebayErrorCode when errorId is %s', async (_name, errorId) => {
      // Given
      const page = new MessagesPage({ sends: [httpError(400, errorId), SENT] });

      // When
      const refused = await page.send();
      const retried = await page.send();

      // Then
      expect(refused.status).toBe(422);
      expect(refused.body.error.code).toBe('EBAY_REQUEST_REJECTED');
      expect(refused.body.error.details?.ebayErrorCode).toBeUndefined();
      expect(retried.status).toBe(200);
      expect(page.sends()).toHaveLength(2);
    });
  });

  describe('unknown delivery', () => {
    it.each<[string, Error]>([
      ['eBay 302', httpError(302)],
      ['eBay 401', httpError(401)],
      ['eBay 408', httpError(408)],
      ['eBay 409', httpError(409)],
      ['eBay 429', httpError(429)],
      ['eBay 500', httpError(500, 335000)],
      ['eBay 502', httpError(502)],
      ['eBay 503', httpError(503)],
      ['a timeout', httpError(undefined, undefined, 'ECONNABORTED')],
      ['a connection reset', httpError(undefined, undefined, 'ECONNRESET')],
      ['an error that is not from axios', new Error('socket closed')],
    ])(
      'should answer 502 MESSAGE_DELIVERY_UNKNOWN to %s and never send again',
      async (_name, failure) => {
        // Given
        const page = new MessagesPage({ sends: [failure, SENT] });

        // When
        const unknown = await page.send();
        const retried = await page.send();

        // Then
        expect(unknown.status).toBe(502);
        expect(unknown.body.error.code).toBe('MESSAGE_DELIVERY_UNKNOWN');
        expect(retried.status).toBe(409);
        expect(retried.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
        expect(page.sends()).toHaveLength(1);
      },
    );

    it('should stay MESSAGE_DELIVERY_UNKNOWN when the refresh after a 401 fails', async () => {
      // Given
      const invalidGrant = new AxiosError(
        'refused',
        'ERR_BAD_REQUEST',
        undefined,
        {},
        {
          status: 400,
          statusText: '',
          headers: {},
          config: { headers: new AxiosHeaders() },
          data: { error: 'invalid_grant' },
        },
      );
      const page = new MessagesPage({ sends: [httpError(401), SENT], refresh: invalidGrant });

      // When
      const res = await page.send();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('MESSAGE_DELIVERY_UNKNOWN');
      expect(page.sends()).toHaveLength(1);
    });
  });

  describe('store failure after the send', () => {
    it('should answer 200 SENT when eBay accepted, and keep the key in progress', async () => {
      // Given
      const page = new MessagesPage();
      page.idempotencyStore.complete.mockRejectedValueOnce(new Error('database down'));

      // When
      const res = await page.send();
      const retried = await page.send();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'SENT' });
      expect(retried.status).toBe(409);
      expect(retried.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(page.sends()).toHaveLength(1);
    });

    it('should answer 422 EBAY_REQUEST_REJECTED when eBay refused, and keep the key in progress', async () => {
      // Given
      const page = new MessagesPage({ sends: [httpError(400, 355006), SENT] });
      page.idempotencyStore.release.mockRejectedValueOnce(new Error('database down'));

      // When
      const res = await page.send();
      const retried = await page.send();

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('EBAY_REQUEST_REJECTED');
      expect(retried.status).toBe(409);
      expect(retried.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect(page.sends()).toHaveLength(1);
    });
  });

  describe('no late send', () => {
    // Only the clock is faked (Date, performance, hrtime): timers and I/O stay real.
    beforeEach(() => {
      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
        ],
      });
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    /** The first order read takes `ms`. */
    const slowRead = (page: MessagesPage, ms: number) => {
      const read = page.ebayRequest.get.getMockImplementation() as typeof page.ebayRequest.get;
      let slow = true;
      page.ebayRequest.get.mockImplementation(async (url, config) => {
        if (slow && url.includes('/sell/fulfillment/')) {
          slow = false;
          jest.advanceTimersByTime(ms);
        }
        return read(url, config);
      });
    };

    /** The token expires after the order read: the send refreshes it first, in `ms`. */
    const slowRefresh = (page: MessagesPage, ms: number) => {
      const tokens = (expiresInMs: number) => ({
        accessToken: 'access',
        accessTokenExpiresAt: new Date(Date.now() + expiresInMs),
        refreshToken: 'refresh-token',
        refreshTokenExpiresAt: null,
      });
      page.tokenStore.get
        .mockResolvedValueOnce(tokens(60 * 60 * 1000))
        .mockResolvedValueOnce(tokens(0))
        .mockResolvedValueOnce(tokens(0));
      page.ebayRequest.postForm.mockImplementationOnce(async () => {
        jest.advanceTimersByTime(ms);
        return { data: { access_token: 'new-access', expires_in: 7200 } };
      });
    };

    it.each<[string, (page: MessagesPage) => void]>([
      ['the order read takes 20 s', (page) => slowRead(page, 20_000)],
      [
        'the order read (12 s) and a refresh after the reservation (9 s) add up',
        (page) => {
          slowRead(page, 12_000);
          slowRefresh(page, 9_000);
        },
      ],
    ])('should send nothing when %s, and free the key', async (_name, slowDown) => {
      // Given
      const page = new MessagesPage();
      slowDown(page);

      // When
      const late = await page.send();
      const sentLate = page.sends().length;
      const retried = await page.send();

      // Then
      expect(late.status).toBe(502);
      expect(late.body.error.code).toBe('EBAY_API_ERROR');
      expect(sentLate).toBe(0);
      expect(retried.status).toBe(200);
      expect(page.sends()).toHaveLength(1);
    });

    it('should still send just under 20 s', async () => {
      // Given
      const page = new MessagesPage();
      slowRead(page, 19_999);

      // When
      const res = await page.send();

      // Then
      expect(res.status).toBe(200);
      expect(page.sends()).toHaveLength(1);
    });
  });

  describe('total duration of the send', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should abort the send after 30 s overall, and keep the key', async () => {
      // Given: axios' `timeout` only bounds inactivity, a trickling answer never trips it.
      const deadline = new AbortController();
      const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      const page = new MessagesPage();
      page.ebayRequest.post.mockImplementationOnce(async (_url, _body, config) => {
        // The deadline passes while eBay is still answering.
        deadline.abort();
        if ((config as { signal?: AbortSignal }).signal?.aborted) throw new CanceledError();
        return SENT;
      });

      // When
      const res = await page.send();
      const retried = await page.send();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('MESSAGE_DELIVERY_UNKNOWN');
      expect(timeout).toHaveBeenCalledWith(30_000);
      expect(retried.status).toBe(409);
      expect(page.sends()).toHaveLength(1);
    });
  });

  describe('retry with the same Idempotency-Key', () => {
    it('should answer the same 200 after a success, without sending again', async () => {
      // Given
      const page = new MessagesPage();
      const first = await page.send();

      // When
      const retried = await page.send();

      // Then
      expect(retried.status).toBe(200);
      expect(retried.body).toEqual(first.body);
      expect(page.sends()).toHaveLength(1);
    });

    it('should answer 409 IDEMPOTENCY_IN_PROGRESS while the send is running', async () => {
      // Given
      let answer: (value: Answer) => void = () => undefined;
      let started: () => void = () => undefined;
      const sending = new Promise<void>((resolve) => {
        started = resolve;
      });
      const pending = new Promise<Answer>((resolve) => {
        answer = resolve;
      });
      const page = new MessagesPage();
      page.ebayRequest.post.mockImplementationOnce(async () => {
        started();
        return pending;
      });
      const first = page.send().then((res) => res);
      await Promise.race([sending, first]);

      // When
      const second = await page.send();
      answer(SENT);

      // Then
      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
      expect((await first).status).toBe(200);
      expect(page.sends()).toHaveLength(1);
    });

    it('should answer 422 IDEMPOTENCY_KEY_REUSED to another body, without sending', async () => {
      // Given
      const page = new MessagesPage();
      await page.send();

      // When
      const res = await page.send({ orderId: ORDER_ID, text: 'Un autre texte' });

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(page.sends()).toHaveLength(1);
    });
  });

  describe('privacy', () => {
    it.each<[string, Answer | Error, number]>([
      ['a success', SENT, 200],
      ['a refusal', httpError(400, 355006), 422],
      ['an unknown delivery', httpError(500, 335000), 502],
    ])(
      'should keep the text, the buyer and eBay messages out of logs, answer and store on %s',
      async (_name, answer, status) => {
        // Given
        const page = new MessagesPage({ sends: [answer] });

        // When
        const res = await page.send();

        // Then
        expect(res.status).toBe(status);
        for (const marker of ['TEXT_MARKER', BUYER, EBAY_MESSAGE]) {
          expect(res.text).not.toContain(marker);
          expect(page.logger.text()).not.toContain(marker);
          expect(page.storedArguments()).not.toContain(marker);
        }
      },
    );
  });
});
