import { createHash } from 'node:crypto';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import request from 'supertest';
import type { AppConfig } from '../../config/env';
import {
  createEbayClientFactory,
  createEbayGateway,
  type EbayHttpRequest,
  redactEbayError,
} from '../../ebay';
import { createLogSerializer } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { OrderService } from '../../services/orderService';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { EBAY_CONFIG, httpConfig } from '../../testing/fixtures';
import { createTestIdempotencyGuard } from '../../testing/inMemoryIdempotencyStore';
import { createApp } from '.';

const API_KEY = 'conversations-test-gateway-api-key-012345';
const READONLY_KEY = 'conversations-test-readonly-api-key-0123';
const READ_KEY = 'conversations-test-scoped-read-key-01234';
const MESSAGES_READ_KEY = 'conversations-test-scoped-msg-read-key-01';
const MESSAGES_SEND_KEY = 'conversations-test-scoped-msg-send-key-01';
const OTHER_SCOPES_KEY = 'conversations-test-scoped-other-key-0123';

const MESSAGE_SCOPE = 'https://api.ebay.com/oauth/api_scope/commerce.message';
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const CONVERSATION_ID = '1000000000001';
const ITEM_ID = '110000000001';
const SELLER = 'seller_example';
const BUYER = 'BUYER_MARKER_example';
const TEXT = 'TEXT_MARKER Bonjour, cette piece convient-elle ?';
const PHOTO = 'https://i.ebayimg.com/images/g/PHOTO_MARKER/s-l1600.jpg?set_id=880000000F';

const LIST_PATH = `/accounts/${ACCOUNT_ID}/conversations`;
const ONE_PATH = `${LIST_PATH}/${CONVERSATION_ID}`;
const EBAY_PATH = '/commerce/message/v1/conversation';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const HTTP: AppConfig['http'] = {
  ...httpConfig(API_KEY),
  readOnlyApiKey: READONLY_KEY,
  scopedApiKeys: [
    { name: 'reader', sha256: sha256(READ_KEY), scopes: ['read'] },
    { name: 'message-reader', sha256: sha256(MESSAGES_READ_KEY), scopes: ['messages:read'] },
    { name: 'message-sender', sha256: sha256(MESSAGES_SEND_KEY), scopes: ['messages:send'] },
    {
      name: 'other-scopes',
      sha256: sha256(OTHER_SCOPES_KEY),
      scopes: ['read', 'accounts:connect', 'listings:write', 'listings:validate', 'messages:send'],
    },
  ],
};

type EbayMessage = {
  messageId?: string;
  messageBody?: string;
  senderUsername?: string;
  recipientUsername?: string;
  createdDate?: string;
  messageMedia?: { mediaName?: string; mediaType?: string; mediaUrl?: string }[];
};

/** A message from the buyer to the seller, sent `minute` minutes after noon. */
const message = (minute: number, overrides: Partial<EbayMessage> = {}): EbayMessage => ({
  messageId: `5${String(minute).padStart(12, '0')}`,
  messageBody: TEXT,
  senderUsername: BUYER,
  recipientUsername: SELLER,
  createdDate: new Date(Date.UTC(2026, 11, 20, 12, minute)).toISOString(),
  ...overrides,
});

const fromSeller = { senderUsername: SELLER, recipientUsername: BUYER };

/** A getConversations entry; eBay's `createdDate` of a conversation is its last message's date. */
const conversation = (overrides: Record<string, unknown> = {}) => ({
  conversationId: CONVERSATION_ID,
  conversationType: 'FROM_MEMBERS',
  conversationStatus: 'ACTIVE',
  createdDate: '2026-12-20T12:00:00.000Z',
  referenceId: ITEM_ID,
  referenceType: 'LISTING',
  latestMessage: message(0),
  unreadCount: 1,
  ...overrides,
});

const conversationPage = (conversations: object[], total = conversations.length) => ({
  conversations,
  total,
});

const ebayError = (status: number, errorId?: number) => {
  const config = {
    method: 'get',
    url: `https://api.sandbox.ebay.com${EBAY_PATH}`,
    headers: new AxiosHeaders({ Authorization: 'Bearer access' }),
  } as InternalAxiosRequestConfig;
  const data = { errors: [{ errorId, message: `${TEXT} ${BUYER}` }] };
  return new AxiosError(
    'request failed',
    'ERR_BAD_RESPONSE',
    config,
    {},
    { status, statusText: '', headers: {}, config, data },
  );
};

type Query = Record<string, string>;

interface Scenario {
  scopes?: string[];
  /** getConversations answer. */
  list?: object | Error;
  /** Messages of the conversation, as eBay returns them: newest first, 50 per page. */
  messages?: EbayMessage[];
  /** Replaces the whole getConversation answer. */
  one?: (query: Query) => object | Error;
  conversationType?: string;
}

/** `params` of the request and the query string of its URL, as strings. */
const queryOf = (url: string, config: unknown): Query => {
  const params = (config as { params?: Record<string, unknown> } | undefined)?.params ?? {};
  return {
    ...Object.fromEntries(new URL(url).searchParams),
    ...Object.fromEntries(
      Object.entries(params)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([name, value]) => [name, String(value)]),
    ),
  };
};

/**
 * The conversation routes on the real app, service and eBay layer; only the stores and the HTTP
 * layer under ebay-api are fake, so every request sent to eBay is counted.
 */
class ConversationsPage {
  readonly ebayRequest;
  readonly tokenStore: jest.Mocked<TokenStore>;
  readonly markNeedsReauth = jest.fn(async () => true);
  readonly logger = makeTestLogger();
  private readonly app: ReturnType<typeof createApp>;

  constructor({
    scopes = [MESSAGE_SCOPE],
    list = conversationPage([conversation()]),
    messages = [message(0)],
    one,
    conversationType = 'FROM_MEMBERS',
  }: Scenario = {}) {
    const answerOne =
      one ??
      ((query: Query) => {
        const limit = Number(query.limit ?? 50);
        const offset = Number(query.offset ?? 0);
        const more = offset + limit < messages.length;
        return {
          conversationType,
          conversationStatus: 'ACTIVE',
          messages: messages.slice(offset, offset + limit),
          total: messages.length,
          limit,
          offset,
          ...(more
            ? {
                next: `https://api.sandbox.ebay.com${EBAY_PATH}/${CONVERSATION_ID}?conversation_type=FROM_MEMBERS&limit=${limit}&offset=${offset + limit}`,
              }
            : {}),
        };
      });
    this.ebayRequest = {
      instance: {},
      get: jest.fn(async (url: string, config?: unknown) => {
        if (url.includes('/identity/')) return { data: { userId: 'u', username: SELLER } };
        const { pathname } = new URL(url);
        let answer: object | Error;
        if (pathname === EBAY_PATH) answer = list;
        else if (pathname.startsWith(`${EBAY_PATH}/`)) answer = answerOne(queryOf(url, config));
        else throw new Error(`unexpected get ${url}`);
        if (answer instanceof Error) throw answer;
        // Through JSON, as on the wire: an absent field is an absent key.
        return { data: JSON.parse(JSON.stringify(answer)) };
      }),
      post: jest.fn().mockRejectedValue(new Error('unexpected post')),
      postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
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
      markNeedsReauth: this.markNeedsReauth,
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
        config: EBAY_CONFIG,
        tokenStore: this.tokenStore,
        accountStore,
        request: this.ebayRequest as unknown as EbayHttpRequest,
      }),
    });
    this.app = createApp({
      services: {
        accountService: {} as never,
        listingService: {} as never,
        orderService: new OrderService({ ebay, idempotency: createTestIdempotencyGuard() }),
        feedbackService: {} as never,
      },
      http: HTTP,
      logSerializer: createLogSerializer([redactEbayError]),
      logger: this.logger.logger,
    });
  }

  get(path: string, key: string | null = API_KEY) {
    const call = request(this.app).get(path);
    return key === null ? call : call.set('Authorization', `Bearer ${key}`);
  }

  head(path: string, key: string) {
    return request(this.app).head(path).set('Authorization', `Bearer ${key}`);
  }

  list(query = '') {
    return this.get(`${LIST_PATH}${query}`);
  }

  read(id = CONVERSATION_ID) {
    return this.get(`${LIST_PATH}/${id}`);
  }

  /** Every request sent to the Message API; nothing but GET may reach eBay. */
  messageCalls() {
    const { post, postForm, put, delete: remove } = this.ebayRequest;
    for (const method of [post, postForm, put, remove]) expect(method).not.toHaveBeenCalled();
    return this.ebayRequest.get.mock.calls
      .filter(([url]) => !url.includes('/identity/'))
      .map(([url, config]) => ({ path: new URL(url).pathname, query: queryOf(url, config) }));
  }

  ebayCalls() {
    const { get, post, postForm, put, delete: remove } = this.ebayRequest;
    return [get, post, postForm, put, remove].flatMap((method) => method.mock.calls);
  }
}

/** A conversation read whose only message carries this attachment. */
const attachmentOf = async (mediaType: string, mediaUrl?: string) => {
  const media = { mediaName: 'file', mediaType, ...(mediaUrl ? { mediaUrl } : {}) };
  const page = new ConversationsPage({ messages: [message(0, { messageMedia: [media] })] });
  const res = await page.read();
  expect(res.status).toBe(200);
  return res.body.messages[0].attachments;
};

describe('GET /accounts/:id/conversations', () => {
  describe('listing', () => {
    it('should answer a page of conversations with the buyer, the listing and the last message', async () => {
      // Given
      const page = new ConversationsPage();

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        items: [
          {
            id: CONVERSATION_ID,
            buyer: { username: BUYER },
            listingId: ITEM_ID,
            lastMessage: { from: 'BUYER', createdAt: '2026-12-20T12:00:00.000Z', excerpt: TEXT },
          },
        ],
        page: 1,
        pageSize: 25,
        total: 1,
      });
    });

    it('should name the recipient as the buyer when the seller wrote last, whatever the case', async () => {
      // Given
      const latestMessage = message(0, {
        senderUsername: SELLER.toUpperCase(),
        recipientUsername: BUYER,
      });
      const page = new ConversationsPage({
        list: conversationPage([conversation({ latestMessage })]),
      });

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0].buyer).toEqual({ username: BUYER });
      expect(res.body.items[0].lastMessage.from).toBe('SELLER');
    });

    it.each([
      ['no reference', { referenceId: undefined, referenceType: undefined }],
      ['a reference that is not a listing', { referenceType: 'ORDER' }],
    ])('should give listingId null with %s', async (_name, reference) => {
      // Given
      const page = new ConversationsPage({
        list: conversationPage([conversation(reference)]),
      });

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0].listingId).toBeNull();
    });

    it('should cut the excerpt to 200 characters', async () => {
      // Given
      const latestMessage = message(0, { messageBody: `${'a'.repeat(200)}bbb` });
      const page = new ConversationsPage({
        list: conversationPage([conversation({ latestMessage })]),
      });

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0].lastMessage.excerpt).toBe('a'.repeat(200));
    });

    it('should not cut an emoji in half in the excerpt', async () => {
      // Given: the emoji takes the 200th and 201st UTF-16 units.
      const messageBody = `${'a'.repeat(199)}\u{1F600}bbb`;
      const latestMessage = message(0, { messageBody });
      const page = new ConversationsPage({
        list: conversationPage([conversation({ latestMessage })]),
      });

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(200);
      const { excerpt } = res.body.items[0].lastMessage;
      expect([`${'a'.repeat(199)}`, `${'a'.repeat(199)}\u{1F600}`]).toContain(excerpt);
    });

    it('should give an empty excerpt for a last message without body', async () => {
      // Given
      const latestMessage = message(0, { messageBody: undefined });
      const page = new ConversationsPage({
        list: conversationPage([conversation({ latestMessage })]),
      });

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items[0].lastMessage.excerpt).toBe('');
    });

    it('should answer an empty page when the account has no conversation', async () => {
      // Given
      const page = new ConversationsPage({ list: { total: 0 } });

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ items: [], page: 1, pageSize: 25, total: 0 });
    });
  });

  describe('former username of the seller', () => {
    /** A conversation whose last message was written under a username the account no longer has. */
    const former = conversation({
      conversationId: '1000000000002',
      latestMessage: message(1, {
        messageBody: 'FORMER_MARKER',
        senderUsername: 'BUYER_FORMER_MARKER',
        recipientUsername: 'former_seller_example',
      }),
    });

    it.each([
      ['the other conversations', [conversation(), former], [CONVERSATION_ID]],
      ['no conversation at all', [former], []],
    ])('should omit it, answer %s and keep eBay total', async (_name, conversations, ids) => {
      // Given
      const page = new ConversationsPage({ list: conversationPage(conversations, 7) });

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.items.map(({ id }: { id: string }) => id)).toEqual(ids);
      expect(res.body.total).toBe(7);
      expect(res.text).not.toContain('FORMER_MARKER');
    });
  });

  describe('query sent to eBay', () => {
    it('should ask for the first 25 member conversations by default', async () => {
      // Given
      const page = new ConversationsPage();

      // When
      await page.list();

      // Then
      const calls = page.messageCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].path).toBe(EBAY_PATH);
      expect(calls[0].query).toMatchObject({
        conversation_type: 'FROM_MEMBERS',
        limit: '25',
        offset: '0',
      });
      expect(calls[0].query).not.toHaveProperty('start_time');
    });

    it('should translate page, pageSize and since, and give eBay total as the total', async () => {
      // Given
      const page = new ConversationsPage({
        list: conversationPage([conversation()], 120),
      });

      // When
      const res = await page.list('?page=3&pageSize=50&since=2026-12-01T00:00:00.000Z');

      // Then
      expect(res.body).toMatchObject({ page: 3, pageSize: 50, total: 120 });
      expect(page.messageCalls()[0].query).toMatchObject({
        conversation_type: 'FROM_MEMBERS',
        limit: '50',
        offset: '100',
        start_time: '2026-12-01T00:00:00.000Z',
      });
    });

    it.each([
      'pageSize=51',
      'pageSize=0',
      'page=0',
      'since=yesterday',
      'since=2099-01-01T00:00:00.000Z',
    ])('should answer 400 to %s without calling eBay', async (query) => {
      // Given
      const page = new ConversationsPage();

      // When
      const res = await page.list(`?${query}`);

      // Then
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(page.ebayCalls()).toEqual([]);
    });
  });

  describe('errors', () => {
    it.each<[string, Record<string, unknown>]>([
      ['no id', { conversationId: undefined }],
      ['no latest message', { latestMessage: undefined }],
      ['no sender', { latestMessage: message(0, { senderUsername: undefined }) }],
      ['no date', { latestMessage: message(0, { createdDate: undefined }) }],
    ])('should answer 502 to a conversation with %s', async (_name, overrides) => {
      // Given
      const page = new ConversationsPage({
        list: conversationPage([conversation(overrides)]),
      });

      // When
      const res = await page.list();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });
});

describe('GET /accounts/:id/conversations/:conversationId', () => {
  describe('reading', () => {
    it('should answer the messages oldest first, with their author', async () => {
      // Given: eBay returns the newest first.
      const page = new ConversationsPage({
        messages: [message(5, { ...fromSeller, messageBody: 'Oui, elle convient.' }), message(0)],
      });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: CONVERSATION_ID,
        buyer: { username: BUYER },
        messages: [
          {
            id: message(0).messageId,
            from: 'BUYER',
            createdAt: '2026-12-20T12:00:00.000Z',
            text: TEXT,
            attachments: [],
          },
          {
            id: message(5).messageId,
            from: 'SELLER',
            createdAt: '2026-12-20T12:05:00.000Z',
            text: 'Oui, elle convient.',
            attachments: [],
          },
        ],
      });
      expect(page.messageCalls()).toEqual([
        {
          path: `${EBAY_PATH}/${CONVERSATION_ID}`,
          query: expect.objectContaining({ conversation_type: 'FROM_MEMBERS', limit: '50' }),
        },
      ]);
    });

    it('should name the buyer when the seller wrote every message, whatever the case', async () => {
      // Given
      const page = new ConversationsPage({
        messages: [message(0, { ...fromSeller, senderUsername: SELLER.toUpperCase() })],
      });

      // When
      const res = await page.read();

      // Then
      expect(res.body.buyer).toEqual({ username: BUYER });
      expect(res.body.messages[0].from).toBe('SELLER');
    });

    it('should give an empty text for a message without body', async () => {
      // Given
      const page = new ConversationsPage({
        messages: [message(0, { messageBody: undefined })],
      });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.messages[0].text).toBe('');
    });
  });

  describe('buyer renamed during the exchange', () => {
    it('should give every message with its author, under the latest username', async () => {
      // Given: the buyer wrote and was written to as `formerBuyer`, then as BUYER.
      const formerBuyer = 'former_buyer_example';
      const page = new ConversationsPage({
        messages: [
          message(3, fromSeller),
          message(2),
          message(1, { senderUsername: SELLER, recipientUsername: formerBuyer }),
          message(0, { senderUsername: formerBuyer }),
        ],
      });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.buyer).toEqual({ username: BUYER });
      expect(res.body.messages.map(({ id, from }: Record<string, string>) => [id, from])).toEqual([
        [message(0).messageId, 'BUYER'],
        [message(1).messageId, 'SELLER'],
        [message(2).messageId, 'BUYER'],
        [message(3).messageId, 'SELLER'],
      ]);
    });
  });

  describe('former username of the seller', () => {
    const former = 'former_seller_example';

    it('should give every message exchanged with the buyer, with its author', async () => {
      // Given: two messages from before the rename, one after.
      const page = new ConversationsPage({
        messages: [
          message(2, fromSeller),
          message(1, { senderUsername: BUYER.toUpperCase(), recipientUsername: former }),
          message(0, { senderUsername: former, recipientUsername: BUYER }),
        ],
      });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.buyer).toEqual({ username: BUYER });
      expect(res.body.messages.map(({ id, from }: Record<string, string>) => [id, from])).toEqual([
        [message(0).messageId, 'SELLER'],
        [message(1).messageId, 'BUYER'],
        [message(2).messageId, 'SELLER'],
      ]);
    });
  });

  describe('pages of eBay', () => {
    /** `count` messages, newest first. */
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => message(count - 1 - index));

    it('should read every page', async () => {
      // Given
      const page = new ConversationsPage({ messages: many(120) });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.messages.map(({ id }: { id: string }) => id)).toEqual(
        many(120)
          .reverse()
          .map(({ messageId }) => messageId),
      );
      expect(page.messageCalls().map(({ query }) => query.offset ?? '0')).toEqual([
        '0',
        '50',
        '100',
      ]);
      for (const { query } of page.messageCalls()) {
        expect(query.conversation_type).toBe('FROM_MEMBERS');
      }
    });

    it('should give once a message eBay returns on two pages', async () => {
      // Given: a message arrived between the two reads and shifted the pages.
      const messages = many(60);
      const page = new ConversationsPage({
        one: (query) => ({
          conversationType: 'FROM_MEMBERS',
          messages:
            Number(query.offset ?? 0) === 0 ? messages.slice(0, 50) : messages.slice(49, 60),
          total: 60,
          ...(Number(query.offset ?? 0) === 0
            ? {
                next: `https://api.sandbox.ebay.com${EBAY_PATH}/${CONVERSATION_ID}?limit=50&offset=50`,
              }
            : {}),
        }),
      });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(60);
    });

    it('should read a conversation of 500 messages', async () => {
      // Given
      const page = new ConversationsPage({ messages: many(500) });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(500);
      expect(page.messageCalls()).toHaveLength(10);
    });

    it.each([
      ['the first page is empty', 0],
      ['a later page is empty', 50],
    ])(
      'should answer 502, never a partial conversation, when %s before eBay total',
      async (_name, given) => {
        // Given: eBay announces 60 messages.
        const messages = many(given);
        const page = new ConversationsPage({
          one: (query) => ({
            conversationType: 'FROM_MEMBERS',
            messages: Number(query.offset ?? 0) === 0 ? messages : [],
            total: 60,
          }),
        });

        // When
        const res = await page.read();

        // Then
        expect(res.status).toBe(502);
        expect(res.body.error.code).toBe('EBAY_API_ERROR');
        expect(res.text).not.toContain('TEXT_MARKER');
      },
    );

    it('should answer 422 CONVERSATION_TOO_LARGE from the first page beyond 500 messages', async () => {
      // Given
      const page = new ConversationsPage({ messages: many(501) });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('CONVERSATION_TOO_LARGE');
      expect(res.body.error.details).toEqual({ limit: 500 });
      expect(page.messageCalls()).toHaveLength(1);
    });
  });

  describe('attachments', () => {
    it('should keep the URL of a photo hosted by eBay, query string included', async () => {
      // Given / When
      const attachments = await attachmentOf('IMAGE', PHOTO);

      // Then
      expect(attachments).toEqual([{ type: 'IMAGE', url: PHOTO }]);
    });

    it.each([
      ['in http', 'http://i.ebayimg.com/a.jpg'],
      ['on another host', 'https://images.example.com/a.jpg'],
      ['on a host ending like eBay', 'https://i.ebayimg.com.example.com/a.jpg'],
      ['on another eBay subdomain', 'https://other.ebayimg.com/a.jpg'],
      ['with a port', 'https://i.ebayimg.com:8443/a.jpg'],
      ['with credentials', 'https://user:secret@i.ebayimg.com/a.jpg'],
      ['with the eBay host as credentials', 'https://i.ebayimg.com@example.com/a.jpg'],
      ['that is not a URL', 'not a url'],
      ['that is missing', undefined],
    ])('should give url null to a photo %s', async (_name, mediaUrl) => {
      // Given / When
      const attachments = await attachmentOf('IMAGE', mediaUrl);

      // Then
      expect(attachments).toEqual([{ type: 'IMAGE', url: null }]);
    });

    it.each([
      ['PDF', 'PDF'],
      ['DOC', 'DOC'],
      ['TXT', 'TXT'],
      ['VIDEO', 'OTHER'],
    ])('should give a %s attachment the type %s and no URL', async (mediaType, type) => {
      // Given / When
      const attachments = await attachmentOf(mediaType, PHOTO);

      // Then
      expect(attachments).toEqual([{ type, url: null }]);
    });
  });

  describe('not found', () => {
    it.each([
      [404, 355000],
      [400, 355007],
    ])(
      'should answer 404 to a conversation eBay does not know (%i, errorId %i)',
      async (status, errorId) => {
        // Given
        const page = new ConversationsPage({ one: () => ebayError(status, errorId) });

        // When
        const res = await page.read();

        // Then
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('NOT_FOUND');
        expect(page.messageCalls()).toHaveLength(1);
      },
    );

    it.each([
      ['with a dot', 'abc.def'],
      ['of 101 characters', 'a'.repeat(101)],
      ['with encoded slashes', '1%2F..%2Fupdate_conversation'],
      ['with an encoded query string', '123%3Flimit%3D1'],
    ])('should answer 404 to an id %s without calling eBay', async (_name, id) => {
      // Given
      const page = new ConversationsPage();

      // When
      const res = await page.read(id);

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(page.ebayCalls()).toEqual([]);
    });

    it.each<[string, Scenario]>([
      ['without any message', { messages: [] }],
      [
        'where no message carries the username of the account',
        { messages: [message(0, { recipientUsername: 'former_seller_example' })] },
      ],
      [
        'with a message unrelated to the buyer and to the account',
        {
          messages: [
            message(1),
            message(0, {
              senderUsername: 'stranger_example',
              recipientUsername: 'former_seller_example',
            }),
          ],
        },
      ],
      ['coming from eBay', { conversationType: 'FROM_EBAY' }],
    ])('should answer 404 without data to a conversation %s', async (_name, scenario) => {
      // Given
      const page = new ConversationsPage(scenario);

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      expect(res.text).not.toContain(BUYER);
      expect(res.text).not.toContain('TEXT_MARKER');
      expect(page.messageCalls()).toHaveLength(1);
    });

    it.each<[string, Partial<EbayMessage>]>([
      ['no id', { messageId: undefined }],
      ['no sender', { senderUsername: undefined }],
      ['no date', { createdDate: undefined }],
    ])('should answer 502 to a message with %s', async (_name, overrides) => {
      // Given
      const page = new ConversationsPage({ messages: [message(0, overrides)] });

      // When
      const res = await page.read();

      // Then
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EBAY_API_ERROR');
    });
  });
});

describe('both conversation reads', () => {
  const PATHS = [
    ['the list', LIST_PATH],
    ['one conversation', ONE_PATH],
  ] as const;

  describe.each(PATHS)('on %s', (_name, path) => {
    it('should answer 409 EBAY_SCOPE_MISSING without commerce.message, before any eBay call', async () => {
      // Given
      const page = new ConversationsPage({ scopes: [] });

      // When
      const res = await page.get(path);

      // Then
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('EBAY_SCOPE_MISSING');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(page.ebayCalls()).toEqual([]);
      expect(page.tokenStore.get).not.toHaveBeenCalled();
      expect(page.markNeedsReauth).not.toHaveBeenCalled();
    });

    it.each([
      [403, 502, 'EBAY_API_ERROR'],
      [429, 429, 'EBAY_RATE_LIMIT'],
      [500, 502, 'EBAY_API_ERROR'],
    ])(
      'should answer an eBay %i with %i %s, not cached and without eBay words in the logs',
      async (ebayStatus, status, code) => {
        // Given
        const failure = ebayError(ebayStatus);
        const page = new ConversationsPage({ list: failure, one: () => failure });

        // When
        const res = await page.get(path);

        // Then
        expect(res.status).toBe(status);
        expect(res.body.error.code).toBe(code);
        expect(res.headers['cache-control']).toBe('no-store');
        for (const marker of ['TEXT_MARKER', BUYER]) {
          expect(res.text).not.toContain(marker);
          expect(page.logger.text()).not.toContain(marker);
        }
      },
    );

    it('should answer 200 with no-store and log neither text, username nor photo address', async () => {
      // Given
      const withPhoto = message(0, { messageMedia: [{ mediaType: 'IMAGE', mediaUrl: PHOTO }] });
      const page = new ConversationsPage({
        list: conversationPage([conversation({ latestMessage: withPhoto })]),
        messages: [withPhoto],
      });

      // When
      const res = await page.get(path);

      // Then
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      for (const marker of ['TEXT_MARKER', BUYER, 'PHOTO_MARKER']) {
        expect(page.logger.text()).not.toContain(marker);
      }
    });

    it.each([
      ['no key', null, 401],
      ['a key without messages:read', READ_KEY, 403],
    ])('should not let a refusal be cached with %s', async (_key, key, status) => {
      // Given
      const page = new ConversationsPage();

      // When
      const res = await page.get(path, key);

      // Then
      expect(res.status).toBe(status);
      expect(res.headers['cache-control']).toBe('no-store');
    });
  });

  it.each([
    ['a validation error', `${LIST_PATH}?page=0`, 400],
    ['a malformed conversation id', `${LIST_PATH}/abc.def`, 404],
  ])('should not let %s be cached', async (_name, path, status) => {
    // Given
    const page = new ConversationsPage();

    // When
    const res = await page.get(path);

    // Then
    expect(res.status).toBe(status);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  describe('API keys', () => {
    it.each(PATHS)('should open %s to the main key and messages:read', async (_name, path) => {
      // Given
      const page = new ConversationsPage();

      // When
      const statuses = [
        (await page.get(path, API_KEY)).status,
        (await page.get(path, MESSAGES_READ_KEY)).status,
        (await page.head(path, API_KEY)).status,
        (await page.head(path, MESSAGES_READ_KEY)).status,
      ];

      // Then
      expect(statuses).toEqual([200, 200, 200, 200]);
    });

    const CLOSED_KEYS = [
      ['the read scope', READ_KEY],
      ['the read-only key', READONLY_KEY],
      ['messages:send', MESSAGES_SEND_KEY],
      ['every other scope', OTHER_SCOPES_KEY],
    ] as const;

    describe.each(CLOSED_KEYS)('with %s', (_name, key) => {
      it.each(PATHS)('should answer 403 on GET and HEAD of %s', async (_route, path) => {
        // Given
        const page = new ConversationsPage();

        // When
        const get = await page.get(path, key);
        const head = await page.head(path, key);

        // Then
        expect(get.status).toBe(403);
        expect(get.body.error.code).toBe('API_KEY_SCOPE_MISSING');
        expect(get.body.error.details).toEqual({ requiredScope: 'messages:read' });
        expect(head.status).toBe(403);
        expect(page.ebayCalls()).toEqual([]);
      });

      // Refused (403) or no such route (404): never an answer with data.
      it.each([
        ['a trailing slash on the list', `${LIST_PATH}/`],
        ['a trailing slash on one', `${ONE_PATH}/`],
        ['an upper-case list', `/accounts/${ACCOUNT_ID}/CONVERSATIONS`],
        ['an upper-case read', `/accounts/${ACCOUNT_ID}/Conversations/${CONVERSATION_ID}`],
        ['an upper-case prefix', `/ACCOUNTS/${ACCOUNT_ID}/conversations`],
        ['an encoded letter', `/accounts/${ACCOUNT_ID}/%63onversations`],
        ['an encoded letter in a read', `/accounts/${ACCOUNT_ID}/%63onversations/1`],
        ['a double slash before conversations', `/accounts/${ACCOUNT_ID}//conversations`],
        ['a double slash before the id', `${LIST_PATH}//${CONVERSATION_ID}`],
        ['a leading double slash', `/${LIST_PATH}`],
      ])('should give nothing through %s', async (_variant, path) => {
        // Given
        const page = new ConversationsPage();

        // When
        const get = await page.get(path, key);
        const head = await page.head(path, key);

        // Then
        expect([403, 404]).toContain(get.status);
        expect([403, 404]).toContain(head.status);
        expect(page.ebayCalls()).toEqual([]);
      });
    });
  });
});
