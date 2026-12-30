import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createLogSerializer } from '../../errors';
import { makeTestLogger } from '../../logging/testLogger';
import { END_REASONS, MAX_QUANTITY } from '../../services/listingService/schemas';
import { httpConfig } from '../../testing/fixtures';
import { deref, get } from '../../testing/jsonSchema';
import { listRoutes } from '../../testing/listRoutes';
import { createApp, PUBLIC_ROUTES } from '../app';
import { HTTP_STATUS_BY_CODE } from '../errorStatus';
import { buildOpenApiDocument } from '.';

const SPEC_PATH = path.join(__dirname, '..', 'openapi.json');
const METHODS = ['get', 'post', 'patch', 'put', 'delete'];

const fns = <K extends string>(...names: K[]) =>
  Object.fromEntries(names.map((name) => [name, jest.fn()])) as unknown as Record<K, jest.Mock>;

/** The real Express stack, services replaced by jest.fn ports. */
const buildStack = () =>
  createApp({
    services: {
      accountService: fns(
        'createAccount',
        'completeAuthorization',
        'callbackReturn',
        'getSellerIdentity',
        'listAccounts',
        'getAccount',
        'renameAccount',
        'reauthorizeAccount',
        'deleteAccount',
      ),
      listingService: fns(
        'listListings',
        'getListing',
        'updateListing',
        'updateVariation',
        'endListing',
        'validateListing',
      ),
      orderService: fns(
        'listOrders',
        'getOrder',
        'shipOrder',
        'sendMessage',
        'listConversations',
        'getConversation',
      ),
      feedbackService: fns('listFeedback'),
    } as unknown as Parameters<typeof createApp>[0]['services'],
    http: httpConfig('key'),
    logger: makeTestLogger().logger,
    logSerializer: createLogSerializer([]),
  });

const doc = buildOpenApiDocument();

type Op = { method: string; path: string; label: string; operation: unknown };

const OPERATIONS: Op[] = Object.entries((doc.paths ?? {}) as Record<string, unknown>).flatMap(
  ([route, item]) =>
    Object.entries(item as Record<string, unknown>)
      .filter(([method]) => METHODS.includes(method))
      .map(([method, operation]) => ({
        method,
        path: route,
        label: `${method.toUpperCase()} ${route}`,
        operation,
      })),
);

const find = (label: string): Op => {
  const wanted = label.replace(/^\w+/, (method) => method.toUpperCase());
  const found = OPERATIONS.find((op) => op.label === wanted);
  if (!found) throw new Error(`Operation not documented: ${label}`);
  return found;
};

const responsesOf = (op: Op): [string, unknown][] =>
  Object.entries((get(op.operation, 'responses') ?? {}) as Record<string, unknown>);

const isSuccess = (status: string) => status.startsWith('2') || status.startsWith('3');

const errorResponses = (op: Op) => responsesOf(op).filter(([status]) => !isSuccess(status));

const errorCodes = (op: Op): string[] =>
  errorResponses(op).flatMap(([, response]) => (get(response, 'x-error-codes') as string[]) ?? []);

const schemaOf = (response: unknown, mediaType = 'application/json'): unknown =>
  deref(doc, get(response, 'content', mediaType, 'schema'));

const okSchema = (label: string, mediaType = 'application/json'): unknown => {
  const op = find(label);
  const [, response] = responsesOf(op).find(([status]) => status === '200') ?? [];
  return schemaOf(response, mediaType);
};

const bodySchema = (label: string): unknown =>
  deref(doc, get(find(label).operation, 'requestBody', 'content', 'application/json', 'schema'));

const parametersOf = (label: string): Record<string, unknown>[] => {
  const op = find(label);
  const pathLevel = get(doc, 'paths', op.path, 'parameters') ?? [];
  const own = get(op.operation, 'parameters') ?? [];
  return deref(doc, [...(pathLevel as unknown[]), ...(own as unknown[])]) as Record<
    string,
    unknown
  >[];
};

const parameter = (label: string, name: string): Record<string, unknown> => {
  const found = parametersOf(label).find((param) => param.name === name);
  if (!found) throw new Error(`No parameter ${name} on ${label}`);
  return found;
};

const isPublic = (op: Op) =>
  PUBLIC_ROUTES.some((route) => route.method.toLowerCase() === op.method && route.path === op.path);

const hasBody = (op: Op) => get(op.operation, 'requestBody') !== undefined;

const props = (schema: unknown): Record<string, unknown> =>
  (get(schema, 'properties') ?? {}) as Record<string, unknown>;

const LISTINGS = 'GET /accounts/{id}/listings';
const ORDERS = 'GET /accounts/{id}/orders';
const PATCH_LISTING = 'PATCH /accounts/{id}/listings/{itemId}';
const PATCH_VARIATION = 'PATCH /accounts/{id}/listings/{itemId}/variations/{sku}';

class OpenApiPage {
  readonly document = doc;
  readonly stackRoutes = listRoutes(buildStack())
    .filter(({ method }) => method !== 'HEAD')
    .map(({ method, path: route }) => ({
      method: method.toLowerCase(),
      path: route.replace(/:(\w+)/g, '{$1}'),
    }));
}

describe('OpenAPI document', () => {
  describe('sync with the committed file', () => {
    it('should equal src/http/openapi.json', () => {
      // Given
      const committed = JSON.parse(readFileSync(SPEC_PATH, 'utf8'));

      // When
      const built = JSON.parse(JSON.stringify(buildOpenApiDocument()));

      // Then
      if (JSON.stringify(committed) !== JSON.stringify(built)) {
        throw new Error('src/http/openapi.json is out of date: run `npm run openapi`');
      }
      expect(committed).toEqual(built);
    });
  });

  describe('header', () => {
    it('should declare OpenAPI 3.1 and the API version', () => {
      // Given / When
      const info = get(doc, 'info');

      // Then
      expect(doc.openapi).toBe('3.1.0');
      expect(get(info, 'version')).toBe('1.19.0');
      expect(typeof get(info, 'title')).toBe('string');
      expect((get(info, 'title') as string).length).toBeGreaterThan(0);
    });

    it('should declare description, specifics and optional compatibilities on the listing detail only, description marked untrusted', () => {
      // Given / When
      const detail = okSchema('GET /accounts/{id}/listings/{itemId}');
      const list = get(okSchema('GET /accounts/{id}/listings'), 'properties', 'items', 'items');

      // Then
      expect(get(detail, 'required')).toEqual(expect.arrayContaining(['description', 'specifics']));
      expect(get(detail, 'required')).not.toContain('compatibilities');
      expect(get(detail, 'properties', 'compatibilities')).toBeDefined();
      expect(String(get(detail, 'properties', 'description', 'description'))).toMatch(/non fiable/);
      expect(get(list, 'properties', 'description')).toBeUndefined();
      expect(get(list, 'properties', 'specifics')).toBeUndefined();
    });

    it('should document both include values on the listing detail', () => {
      // Given / When
      const include = JSON.stringify(parameter('GET /accounts/{id}/listings/{itemId}', 'include'));

      // Then
      expect(include).toContain('compatibilities');
      expect(include).toContain('details');
    });

    it('should declare an optional details block on the listing detail only', () => {
      // Given / When
      const detail = okSchema('GET /accounts/{id}/listings/{itemId}');
      const list = get(okSchema('GET /accounts/{id}/listings'), 'properties', 'items', 'items');
      const written = okSchema('PATCH /accounts/{id}/listings/{itemId}');

      // Then
      expect(Object.keys(props(get(detail, 'properties', 'details'))).sort()).toEqual([
        'category',
        'condition',
        'dispatchDays',
        'duration',
        'format',
        'location',
        'manufacturer',
        'photos',
        'policies',
        'vatPercent',
      ]);
      expect(get(detail, 'required')).not.toContain('details');
      expect(props(list).details).toBeUndefined();
      expect(props(written).details).toBeUndefined();
    });

    it('should declare reconnectRequired as a required boolean on the account summary and details', () => {
      // Given / When
      const summary = okSchema('GET /accounts/{id}');
      const list = get(okSchema('GET /accounts'), 'properties', 'items', 'items');

      // Then
      for (const schema of [summary, list]) {
        expect(get(schema, 'properties', 'reconnectRequired', 'type')).toBe('boolean');
        expect(get(schema, 'required')).toContain('reconnectRequired');
      }
    });

    it('should protect everything with a bearer key by default', () => {
      // Given / When / Then
      expect(get(doc, 'components', 'securitySchemes', 'bearerAuth')).toEqual({
        type: 'http',
        scheme: 'bearer',
      });
      expect(doc.security).toEqual([{ bearerAuth: [] }]);
    });
  });

  describe('routes', () => {
    const page = new OpenApiPage();

    it('should document every route of the Express app', () => {
      // Given
      const documented = OPERATIONS.map(({ method, path: route }) => `${method} ${route}`);

      // When
      const missing = page.stackRoutes
        .map(({ method, path: route }) => `${method} ${route}`)
        .filter((key) => !documented.includes(key));

      // Then
      expect(missing).toEqual([]);
    });

    it('should not document a route the Express app does not have', () => {
      // Given
      const served = page.stackRoutes.map(({ method, path: route }) => `${method} ${route}`);

      // When
      const unknown = OPERATIONS.map(({ method, path: route }) => `${method} ${route}`).filter(
        (key) => !served.includes(key),
      );

      // Then
      expect(unknown).toEqual([]);
      expect(OPERATIONS.length).toBeGreaterThan(0);
    });
  });

  describe('security', () => {
    it('should open the public routes and give them no 401', () => {
      // Given
      const publicOps = OPERATIONS.filter(isPublic);

      // When / Then
      expect(publicOps.map((op) => op.label).sort()).toEqual([
        'GET /auth/ebay/callback',
        'GET /health',
      ]);
      for (const op of publicOps) {
        expect(get(op.operation, 'security')).toEqual([]);
        expect(responsesOf(op).map(([status]) => status)).not.toContain('401');
      }
    });

    it.each(OPERATIONS.filter((op) => !isPublic(op)).map((op) => [op.label, op] as const))(
      'should inherit the bearer key and list UNAUTHORIZED on %s',
      (_label, op) => {
        // Given / When / Then
        expect(get(op.operation, 'security')).toBeUndefined();
        const unauthorized = responsesOf(op).find(([status]) => status === '401');
        expect(get(unauthorized?.[1], 'x-error-codes')).toContain('UNAUTHORIZED');
      },
    );
  });

  describe('error responses', () => {
    const all = OPERATIONS.map((op) => [op.label, op] as const);

    it.each(
      OPERATIONS.filter((op) => !isPublic(op) && op.method !== 'get').map(
        (op) => [op.label, op] as const,
      ),
    )('should list API_KEY_READ_ONLY under 403 on %s', (_label, op) => {
      // Given
      const forbidden = responsesOf(op).find(([status]) => status === '403');

      // When
      const codes = get(forbidden?.[1], 'x-error-codes');

      // Then
      expect(codes).toContain('API_KEY_READ_ONLY');
    });

    it.each(OPERATIONS.filter((op) => op.method === 'get').map((op) => [op.label, op] as const))(
      'should not list API_KEY_READ_ONLY on %s',
      (_label, op) => {
        // Given / When / Then
        expect(errorCodes(op)).not.toContain('API_KEY_READ_ONLY');
      },
    );

    const TRADING_ROUTES = [
      LISTINGS,
      'GET /accounts/{id}/listings/{itemId}',
      PATCH_VARIATION,
      'POST /accounts/{id}/listings/{itemId}/end',
    ];

    it.each(TRADING_ROUTES)('should list EBAY_REQUEST_REJECTED under 422 on %s', (label) => {
      // Given
      const [, response] = responsesOf(find(label)).find(([status]) => status === '422') ?? [];

      // When
      const codes = get(response, 'x-error-codes');

      // Then
      expect(codes).toContain('EBAY_REQUEST_REJECTED');
    });

    it.each(OPERATIONS.filter((op) => !isPublic(op)).map((op) => [op.label, op] as const))(
      'should list API_KEY_SCOPE_MISSING under 403 on %s',
      (_label, op) => {
        // Given
        const forbidden = responsesOf(op).find(([status]) => status === '403');

        // When
        const codes = get(forbidden?.[1], 'x-error-codes');

        // Then
        expect(codes).toContain('API_KEY_SCOPE_MISSING');
      },
    );

    it('should not list API_KEY_SCOPE_MISSING on the public routes', () => {
      // Given
      const publicOps = OPERATIONS.filter(isPublic);

      // When / Then
      for (const op of publicOps) {
        expect(errorCodes(op)).not.toContain('API_KEY_SCOPE_MISSING');
      }
    });

    it.each(all)('should have a 2xx response on %s', (_label, op) => {
      // Given / When / Then
      expect(responsesOf(op).some(([status]) => isSuccess(status))).toBe(true);
    });

    it.each(all)('should map every listed code to its status on %s', (_label, op) => {
      // Given
      const responses = errorResponses(op);

      // When / Then
      expect(responses.length).toBeGreaterThan(0);
      for (const [status, response] of responses) {
        const codes = get(response, 'x-error-codes') as string[];
        expect(Array.isArray(codes) && codes.length > 0).toBe(true);
        for (const code of codes) {
          expect(HTTP_STATUS_BY_CODE[code as keyof typeof HTTP_STATUS_BY_CODE]).toBe(
            Number(status),
          );
        }
      }
    });

    it.each(all)('should describe the JSON error envelope on %s', (_label, op) => {
      // Given
      const jsonErrors = errorResponses(op).filter(
        ([, response]) => get(response, 'content', 'application/json') !== undefined,
      );

      // When / Then
      for (const [, response] of jsonErrors) {
        const error = props(schemaOf(response)).error;
        expect(Object.keys(props(error)).sort()).toEqual(['code', 'details', 'message']);
        expect(get(error, 'required')).toEqual(expect.arrayContaining(['code', 'message']));
        expect(get(error, 'required')).not.toContain('details');
        expect(get(props(error).code, 'enum')).toEqual(get(response, 'x-error-codes'));
      }
    });

    it.each(all)('should list the common codes on %s', (_label, op) => {
      // Given
      const codes = errorCodes(op);

      // When / Then
      expect(codes).toContain('INTERNAL_ERROR');
      if (op.label !== 'GET /health') expect(codes).toContain('RATE_LIMITED');
      if (hasBody(op)) {
        expect(codes).toEqual(
          expect.arrayContaining([
            'VALIDATION_ERROR',
            'INVALID_JSON',
            'PAYLOAD_TOO_LARGE',
            'UNSUPPORTED_MEDIA_TYPE',
          ]),
        );
      }
      if (op.path.includes('{id}')) expect(codes).toContain('NOT_FOUND');
    });

    it.each([
      [
        'patch /accounts/{id}/listings/{itemId}',
        ['LISTING_ENDED', 'LISTING_HAS_VARIATIONS', 'EBAY_REQUEST_REJECTED'],
      ],
      ['post /accounts/{id}/orders/{orderId}/shipping', ['ORDER_NOT_SHIPPABLE']],
      ['post /accounts/{id}/reauth', ['ACCOUNT_ALREADY_CONNECTED']],
      [
        'get /auth/ebay/callback',
        ['EBAY_ACCOUNT_MISMATCH', 'EBAY_ACCOUNT_ALREADY_LINKED', 'ACCOUNT_ALREADY_CONNECTED'],
      ],
      ...['get /accounts/{id}/me', 'get /accounts/{id}/listings', 'get /accounts/{id}/orders'].map(
        (label) => [
          label,
          ['EBAY_AUTH_REQUIRED', 'EBAY_AUTH_EXPIRED', 'EBAY_API_ERROR', 'EBAY_RATE_LIMIT'],
        ],
      ),
    ] as [string, string[]][])('should list its own codes on %s', (label, expected) => {
      // Given / When
      const codes = errorCodes(find(label));

      // Then
      expect(codes).toEqual(expect.arrayContaining(expected));
    });

    it('should answer the callback with a 303 carrying a Location header', () => {
      // Given
      const op = find('get /auth/ebay/callback');

      // When
      const redirect = responsesOf(op).find(([status]) => status === '303')?.[1];

      // Then
      expect(redirect).toBeDefined();
      expect(get(redirect, 'headers', 'Location')).toBeDefined();
    });

    it('should answer the callback with HTML, success and errors', () => {
      // Given
      const op = find('get /auth/ebay/callback');

      // When
      const html = (response: unknown) => get(response, 'content', 'text/html') !== undefined;

      // Then
      expect(html(responsesOf(op).find(([status]) => status === '200')?.[1])).toBe(true);
      for (const [, response] of errorResponses(op)) expect(html(response)).toBe(true);
    });
  });

  describe('listing validation', () => {
    const VALIDATE = 'POST /accounts/{id}/listings/validate';

    it('should require a strict body without any mode', () => {
      // Given / When
      const body = bodySchema(VALIDATE);
      const source = get(body, 'properties', 'source');

      // Then
      expect(get(body, 'additionalProperties')).toBe(false);
      expect(Object.keys(props(body)).sort()).toEqual([
        'price',
        'quantityAvailable',
        'source',
        'title',
      ]);
      expect(get(body, 'required')).toEqual(
        expect.arrayContaining(['source', 'title', 'price', 'quantityAvailable']),
      );
      expect(get(source, 'additionalProperties')).toBe(false);
      expect(get(source, 'required')).toEqual(expect.arrayContaining(['accountId', 'itemId']));
      expect(get(body, 'properties', 'title', 'maxLength')).toBe(80);
      expect(get(body, 'properties', 'quantityAvailable', 'minimum')).toBe(1);
      expect(get(body, 'properties', 'quantityAvailable', 'maximum')).toBe(MAX_QUANTITY);
    });

    it('should describe the verdict, its texts, the fees and the omitted data', () => {
      // Given / When
      const answer = okSchema(VALIDATE);

      // Then
      expect(Object.keys(props(answer)).sort()).toEqual([
        'errors',
        'fees',
        'omitted',
        'valid',
        'warnings',
      ]);
      for (const list of ['errors', 'warnings']) {
        expect(Object.keys(props(get(answer, 'properties', list, 'items'))).sort()).toEqual([
          'code',
          'fields',
          'message',
          'parameters',
        ]);
      }
      expect(Object.keys(props(get(answer, 'properties', 'fees', 'items'))).sort()).toEqual([
        'amount',
        'discount',
        'type',
      ]);
      expect(get(answer, 'properties', 'omitted', 'items', 'enum')).toEqual([
        'MANUFACTURER',
        'MANUFACTURER_ADDRESS',
        'RESPONSIBLE_PERSON',
        'RESPONSIBLE_PERSON_ADDRESS',
      ]);
    });

    it.each([
      [
        '409',
        [
          'EBAY_AUTH_REQUIRED',
          'EBAY_SCOPE_MISSING',
          'BUSINESS_POLICY_NOT_FOUND',
          'LISTING_ENDED',
          'LISTING_HAS_VARIATIONS',
          'LISTING_NOT_SUPPORTED',
          'EBAY_CONFLICT',
        ],
      ],
      ['422', ['EBAY_REQUEST_REJECTED']],
      ['429', ['EBAY_RATE_LIMIT']],
      ['502', ['EBAY_AUTH_EXPIRED', 'EBAY_API_ERROR', 'LISTING_UNEXPECTEDLY_CREATED']],
    ])('should list its own codes under %s', (status, expected) => {
      // Given
      const [, response] = responsesOf(find(VALIDATE)).find(([code]) => code === status) ?? [];

      // When / Then
      expect(get(response, 'x-error-codes')).toEqual(expect.arrayContaining(expected));
    });
  });

  describe('buyer message', () => {
    const MESSAGES = 'POST /accounts/{id}/messages';

    it('should require a strict body with orderId and text', () => {
      // Given / When
      const body = bodySchema(MESSAGES);

      // Then
      expect(get(body, 'additionalProperties')).toBe(false);
      expect(Object.keys(props(body)).sort()).toEqual(['orderId', 'text']);
      expect((get(body, 'required') as string[]).sort()).toEqual(['orderId', 'text']);
    });

    it('should require the Idempotency-Key header', () => {
      // Given / When
      const header = parameter(MESSAGES, 'Idempotency-Key');

      // Then
      expect(header.in).toBe('header');
      expect(header.required).toBe(true);
    });

    it('should answer the status SENT only', () => {
      // Given / When
      const answer = okSchema(MESSAGES);

      // Then
      expect(Object.keys(props(answer))).toEqual(['status']);
    });

    it.each([
      ['409', ['EBAY_SCOPE_MISSING', 'IDEMPOTENCY_IN_PROGRESS']],
      ['422', ['MESSAGE_CONTENT_REJECTED', 'EBAY_REQUEST_REJECTED', 'IDEMPOTENCY_KEY_REUSED']],
      ['502', ['MESSAGE_DELIVERY_UNKNOWN', 'EBAY_API_ERROR']],
    ])('should list its codes under %s', (status, expected) => {
      // Given
      const [, response] = responsesOf(find(MESSAGES)).find(([code]) => code === status) ?? [];

      // When / Then
      expect(get(response, 'x-error-codes')).toEqual(expect.arrayContaining(expected));
    });
  });

  describe('Idempotency-Key', () => {
    const IDEMPOTENT = [
      'POST /accounts/{id}/orders/{orderId}/shipping',
      'PATCH /accounts/{id}/listings/{itemId}',
      PATCH_VARIATION,
    ];

    it.each(IDEMPOTENT)('should declare the optional header on %s', (label) => {
      // Given / When
      const header = parameter(label, 'Idempotency-Key');

      // Then
      expect(header.in).toBe('header');
      expect(header.required).toBe(false);
      expect(get(header, 'schema', 'maxLength')).toBe(255);
    });

    it.each(IDEMPOTENT)('should list IDEMPOTENCY_KEY_REUSED under 422 on %s', (label) => {
      // Given
      const [, response] = responsesOf(find(label)).find(([status]) => status === '422') ?? [];

      // When / Then
      expect(get(response, 'x-error-codes')).toContain('IDEMPOTENCY_KEY_REUSED');
    });

    it.each(IDEMPOTENT)('should list IDEMPOTENCY_IN_PROGRESS under 409 on %s', (label) => {
      // Given
      const [, response] = responsesOf(find(label)).find(([status]) => status === '409') ?? [];

      // When / Then
      expect(get(response, 'x-error-codes')).toContain('IDEMPOTENCY_IN_PROGRESS');
    });

    it('should not declare the header on any other operation', () => {
      // Given
      const others = OPERATIONS.filter(
        (op) => !IDEMPOTENT.includes(op.label) && op.label !== 'POST /accounts/{id}/messages',
      );

      // When / Then
      for (const op of others) {
        expect(parametersOf(op.label).map((param) => param.name)).not.toContain('Idempotency-Key');
        expect(errorCodes(op)).not.toContain('IDEMPOTENCY_KEY_REUSED');
        expect(errorCodes(op)).not.toContain('IDEMPOTENCY_IN_PROGRESS');
      }
    });
  });

  describe('parameters', () => {
    it.each(OPERATIONS.filter((op) => op.path.includes('{')).map((op) => [op.label, op] as const))(
      'should declare every path parameter as required on %s',
      (_label, op) => {
        // Given
        const names = [...op.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);

        // When / Then
        for (const name of names) {
          const param = parameter(op.label, name);
          expect(param.in).toBe('path');
          expect(param.required).toBe(true);
        }
      },
    );

    it('should type the path parameters', () => {
      // Given / When
      const id = get(parameter(PATCH_VARIATION, 'id'), 'schema');
      const itemId = get(parameter(PATCH_VARIATION, 'itemId'), 'schema');
      const sku = get(parameter(PATCH_VARIATION, 'sku'), 'schema');
      const orderId = get(parameter('GET /accounts/{id}/orders/{orderId}', 'orderId'), 'schema');

      // Then
      expect(get(id, 'format')).toBe('uuid');
      expect(get(itemId, 'pattern')).toBe('^\\d+$');
      expect(get(orderId, 'pattern')).toBe('^\\d{2}-\\d{5}-\\d{5}$');
      expect(get(sku, 'minLength')).toBe(1);
      expect(get(sku, 'maxLength')).toBe(80);
    });

    it.each(['GET /accounts', LISTINGS, ORDERS])('should paginate %s', (label) => {
      // Given / When
      const page = parameter(label, 'page');
      const pageSize = parameter(label, 'pageSize');

      // Then
      expect(page.in).toBe('query');
      expect(page.required).not.toBe(true);
      expect(get(page, 'schema')).toMatchObject({ type: 'integer', minimum: 1, default: 1 });
      expect(pageSize.required).not.toBe(true);
      expect(get(pageSize, 'schema')).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 100,
        default: 25,
      });
    });

    it('should filter the listings by status', () => {
      // Given / When / Then
      expect(get(parameter(LISTINGS, 'status'), 'schema', 'enum')).toEqual(['active', 'ended']);
    });

    it('should search the listings with an optional q of 1 to 80 characters', () => {
      // Given
      const q = parameter(LISTINGS, 'q');

      // When / Then
      expect(q.in).toBe('query');
      expect(q.required).not.toBe(true);
      expect(get(q, 'schema')).toMatchObject({ type: 'string', minLength: 1, maxLength: 80 });
    });

    it('should accept an optional endedSince date-time on the listings', () => {
      // Given
      const endedSince = parameter(LISTINGS, 'endedSince');

      // When / Then
      expect(endedSince.in).toBe('query');
      expect(endedSince.required).not.toBe(true);
      expect(get(endedSince, 'schema')).toMatchObject({ type: 'string', format: 'date-time' });
    });

    it('should list LISTING_SEARCH_TOO_LARGE under 422 on the listings search', () => {
      // Given
      const [, response] = responsesOf(find(LISTINGS)).find(([status]) => status === '422') ?? [];

      // When / Then
      expect(get(response, 'x-error-codes')).toContain('LISTING_SEARCH_TOO_LARGE');
    });

    it('should filter the orders by status and date', () => {
      // Given
      const since = parameter(ORDERS, 'since');

      // When / Then
      expect(get(parameter(ORDERS, 'status'), 'schema', 'enum')).toEqual(['to_ship', 'shipped']);
      expect(get(since, 'schema', 'format')).toBe('date-time');
      expect(JSON.stringify(since)).toContain('future');
    });

    it('should accept an optional modifiedSince date-time on the orders', () => {
      // Given
      const modifiedSince = parameter(ORDERS, 'modifiedSince');

      // When / Then
      expect(modifiedSince.in).toBe('query');
      expect(modifiedSince.required).not.toBe(true);
      expect(get(modifiedSince, 'schema')).toMatchObject({ type: 'string', format: 'date-time' });
      expect(JSON.stringify(modifiedSince)).toContain('future');
      expect(JSON.stringify(modifiedSince)).toContain('90 days');
    });
  });

  describe('request bodies', () => {
    it.each([PATCH_LISTING, PATCH_VARIATION])(
      'should describe the listing update on %s',
      (label) => {
        // Given
        const schema = bodySchema(label);

        // When
        const { price, quantityAvailable } = props(schema);

        // Then
        expect(get(schema, 'additionalProperties')).toBe(false);
        expect(get(schema, 'minProperties')).toBe(1);
        expect(get(price, 'type')).toBe('string');
        expect(typeof get(price, 'pattern')).toBe('string');
        expect(quantityAvailable).toMatchObject({
          type: 'integer',
          minimum: 0,
          maximum: MAX_QUANTITY,
        });
      },
    );

    it('should describe the shipping body', () => {
      // Given
      const schema = bodySchema('POST /accounts/{id}/orders/{orderId}/shipping');

      // When / Then
      expect(get(schema, 'required')).toEqual(
        expect.arrayContaining(['carrier', 'trackingNumber']),
      );
      expect(get(schema, 'required')).not.toContain('shippedAt');
      expect(get(schema, 'additionalProperties')).toBe(false);
      expect(JSON.stringify(props(schema).shippedAt)).toContain('future');
    });

    it('should describe the end-of-listing body', () => {
      // Given
      const schema = bodySchema('POST /accounts/{id}/listings/{itemId}/end');

      // When / Then
      expect(get(props(schema).reason, 'enum')).toEqual([...END_REASONS]);
    });

    it('should make only the end-of-listing and reauth bodies optional', () => {
      // Given
      const withBody = OPERATIONS.filter(hasBody);

      // When
      const optional = withBody
        .filter((op) => get(op.operation, 'requestBody', 'required') === false)
        .map((op) => op.label);
      const required = withBody
        .filter((op) => get(op.operation, 'requestBody', 'required') === true)
        .map((op) => op.label);

      // Then
      expect(optional.sort()).toEqual([
        'POST /accounts/{id}/listings/{itemId}/end',
        'POST /accounts/{id}/reauth',
      ]);
      expect(required).toHaveLength(withBody.length - 2);
    });

    it('should accept an optional https returnUrl in the POST /accounts body', () => {
      // Given
      const schema = bodySchema('POST /accounts');

      // When / Then
      expect(props(schema).returnUrl).toMatchObject({ type: 'string' });
      expect(get(schema, 'required')).not.toContain('returnUrl');
    });

    it('should accept an optional returnUrl in the POST /accounts/{id}/reauth body', () => {
      // Given
      const schema = bodySchema('POST /accounts/{id}/reauth');

      // When / Then
      expect(props(schema).returnUrl).toMatchObject({ type: 'string' });
      expect(get(schema, 'required') ?? []).not.toContain('returnUrl');
    });

    it.each(['POST /accounts', 'PATCH /accounts/{id}'])('should require a label on %s', (label) => {
      // Given
      const schema = bodySchema(label);

      // When / Then
      expect(get(schema, 'required')).toContain('label');
      expect(props(schema).label).toMatchObject({ type: 'string', minLength: 1, maxLength: 100 });
    });
  });

  describe('integer bounds', () => {
    const collect = (node: unknown, key: string): unknown[] =>
      Array.isArray(node)
        ? node.flatMap((item) => collect(item, key))
        : node && typeof node === 'object'
          ? Object.entries(node).flatMap(([name, value]) =>
              name === key ? [value, ...collect(value, key)] : collect(value, key),
            )
          : [];

    it('should not carry the default safe-integer bounds of zod', () => {
      // Given / When
      const maximums = collect(doc, 'maximum');
      const minimums = collect(doc, 'minimum');

      // Then
      expect(maximums).not.toContain(Number.MAX_SAFE_INTEGER);
      expect(minimums).not.toContain(Number.MIN_SAFE_INTEGER);
    });

    it.each(['GET /accounts', LISTINGS, ORDERS])(
      'should leave page unbounded above on %s',
      (label) => {
        // Given / When
        const page = parameter(label, 'page');

        // Then
        expect(get(page, 'schema')).toMatchObject({ minimum: 1 });
        expect(get(page, 'schema')).not.toHaveProperty('maximum');
      },
    );
  });

  describe('responses', () => {
    it('should require the shipping address on the order detail and leave it optional on the list items', () => {
      // Given
      const detail = okSchema('GET /accounts/{id}/orders/{orderId}');
      const listItem = get(props(okSchema(ORDERS)).items, 'items');
      const optionalFields = [
        'shipTo',
        'deliveryCost',
        'paidAt',
        'shippedAt',
        'shippingService',
        'refunds',
        'refundedTotal',
      ];

      // When
      const listRequired = (get(listItem, 'required') ?? []) as string[];

      // Then
      expect(get(detail, 'required')).toContain('shipTo');
      for (const field of optionalFields) {
        expect(props(listItem)).toHaveProperty(field);
        expect(listRequired).not.toContain(field);
      }
      expect(listRequired).toEqual(
        expect.arrayContaining([
          'id',
          'createdAt',
          'status',
          'paymentStatus',
          'buyer',
          'total',
          'items',
        ]),
      );
    });

    it('should require shipments on the order detail, with nullable carrier, tracking number and date, and leave it out of the list items', () => {
      // Given
      const detail = okSchema('GET /accounts/{id}/orders/{orderId}');
      const listItem = get(props(okSchema(ORDERS)).items, 'items');

      // When
      const shipment = get(props(detail), 'shipments', 'items');

      // Then
      expect(get(detail, 'required')).toContain('shipments');
      expect(get(props(detail), 'shipments', 'type')).toBe('array');
      expect(get(shipment, 'required')).toEqual(
        expect.arrayContaining(['carrier', 'trackingNumber', 'shippedAt']),
      );
      expect(Object.keys(props(shipment)).sort()).toEqual([
        'carrier',
        'shippedAt',
        'trackingNumber',
      ]);
      expect(props(listItem)).not.toHaveProperty('shipments');
    });

    it('should keep the buyer username required and the other buyer and line detail fields optional on the list items', () => {
      // Given
      const listItem = get(props(okSchema(ORDERS)).items, 'items');
      const buyer = props(listItem).buyer;
      const line = get(props(listItem).items, 'items');

      // When / Then
      expect(get(buyer, 'required')).toEqual(['username']);
      for (const field of ['email', 'fullName', 'address']) {
        expect(props(buyer)).toHaveProperty(field);
      }
      for (const field of ['deliveryCost', 'ebayCollectedTaxes']) {
        expect(props(line)).toHaveProperty(field);
        expect(get(line, 'required')).not.toContain(field);
      }
      expect(get(line, 'required')).toContain('lineTotal');
    });

    it('should require the non-null discounts on the order detail and leave them optional on the list items', () => {
      // Given
      const detail = okSchema('GET /accounts/{id}/orders/{orderId}');
      const listItem = get(props(okSchema(ORDERS)).items, 'items');
      const detailLine = get(props(detail).items, 'items');
      const listLine = get(props(listItem).items, 'items');

      // When / Then
      for (const [schema, list, field] of [
        [detail, listItem, 'priceDiscount'],
        [detail, listItem, 'deliveryDiscount'],
        [detailLine, listLine, 'discountedLineTotal'],
      ] as const) {
        expect(get(schema, 'required')).toContain(field);
        expect(props(list)).toHaveProperty(field);
        expect(get(list, 'required')).not.toContain(field);
        expect(JSON.stringify(props(schema)[field])).not.toContain('"null"');
        expect(Object.keys(props(props(schema)[field])).sort()).toEqual(['amount', 'currency']);
      }
    });

    it('should document an optional include query parameter on the orders, with the single value details', () => {
      // Given
      const include = parameter(ORDERS, 'include');

      // When / Then
      expect(include.in).toBe('query');
      expect(include.required).not.toBe(true);
      expect(get(include, 'schema', 'enum')).toEqual(['details']);
    });

    it('should list the accounts without tokens nor scopes', () => {
      // Given
      const item = get(props(okSchema('GET /accounts')).items, 'items');

      // When
      const fields = Object.keys(props(item));

      // Then
      expect(get(props(item).createdAt, 'format')).toBe('date-time');
      expect(fields.filter((name) => /token|scope/i.test(name))).toEqual([]);
    });

    it('should expose a nullable string sku on the listing list and detail', () => {
      // Given
      const detail = okSchema('GET /accounts/{id}/listings/{itemId}');
      const listItem = get(props(okSchema(LISTINGS)).items, 'items');

      // When / Then
      for (const schema of [detail, listItem]) {
        expect(JSON.stringify(props(schema).sku)).toContain('"string"');
        expect(JSON.stringify(props(schema).sku)).toContain('"null"');
      }
    });

    it('should expose the same required variations on the listing list items and the detail', () => {
      // Given
      const detail = okSchema('GET /accounts/{id}/listings/{itemId}');
      const listItem = get(props(okSchema(LISTINGS)).items, 'items');

      // When / Then
      expect(props(detail)).toHaveProperty('variations');
      expect(props(listItem)).toHaveProperty('variations');
      expect(get(listItem, 'required')).toContain('variations');
      expect(props(listItem).variations).toEqual(props(detail).variations);
    });

    it.each(['GET /accounts', LISTINGS, ORDERS])('should wrap %s in a page', (label) => {
      // Given / When
      const fields = Object.keys(props(okSchema(label)));

      // Then
      expect(fields).toEqual(expect.arrayContaining(['items', 'page', 'pageSize', 'total']));
    });

    it('should answer the deletion and the health probe', () => {
      // Given / When / Then
      expect(Object.keys(props(okSchema('DELETE /accounts/{id}'))).sort()).toEqual([
        'deleted',
        'id',
      ]);
      expect(Object.keys(props(okSchema('GET /health')))).toEqual(['status']);
    });
  });
  describe('feedback', () => {
    const FEEDBACK = 'GET /accounts/{id}/feedback';

    it('should filter the feedback by type and date, and paginate', () => {
      // Given
      const since = parameter(FEEDBACK, 'since');

      // When / Then
      expect(get(parameter(FEEDBACK, 'type'), 'schema', 'enum')).toEqual([
        'positive',
        'neutral',
        'negative',
      ]);
      expect(get(since, 'schema', 'format')).toBe('date-time');
      expect(JSON.stringify(since)).toContain('future');
      expect(parameter(FEEDBACK, 'page').in).toBe('query');
      expect(get(parameter(FEEDBACK, 'pageSize'), 'schema')).toMatchObject({ maximum: 100 });
    });

    it('should wrap the feedback in a page of whitelisted entries, the comment marked untrusted', () => {
      // Given
      const schema = okSchema(FEEDBACK);
      const entry = get(props(schema).items, 'items');

      // When / Then
      expect(Object.keys(props(schema))).toEqual(
        expect.arrayContaining(['items', 'page', 'pageSize', 'total']),
      );
      expect(Object.keys(props(entry)).sort()).toEqual(
        ['author', 'comment', 'createdAt', 'id', 'lineItemId', 'listing', 'orderId', 'type'].sort(),
      );
      expect(get(props(entry).type, 'enum')).toEqual(['positive', 'neutral', 'negative']);
      expect(String(get(props(entry).comment, 'description'))).toMatch(/non fiable/);
      expect(JSON.stringify(get(props(entry).listing, 'properties', 'title'))).toContain('null');
      expect(get(entry, 'required')).toContain('comment');
    });

    it('should list FEEDBACK_SEARCH_TOO_LARGE under 422 and the eBay codes', () => {
      // Given
      const [, response] = responsesOf(find(FEEDBACK)).find(([status]) => status === '422') ?? [];

      // When / Then
      expect(get(response, 'x-error-codes')).toContain('FEEDBACK_SEARCH_TOO_LARGE');
      expect(errorCodes(find(FEEDBACK))).toEqual(
        expect.arrayContaining(['EBAY_AUTH_REQUIRED', 'EBAY_API_ERROR', 'EBAY_RATE_LIMIT']),
      );
    });
  });

  describe('conversations', () => {
    const LIST = 'GET /accounts/{id}/conversations';
    const ONE = 'GET /accounts/{id}/conversations/{conversationId}';

    it('should document since and a pageSize of 50 at most on the list', () => {
      // Given / When
      const pageSize = get(parameter(LIST, 'pageSize'), 'schema');

      // Then
      expect(pageSize).toMatchObject({ maximum: 50, default: 25 });
      expect(get(parameter(LIST, 'since'), 'schema', 'format')).toBe('date-time');
      expect(parameter(LIST, 'page').in).toBe('query');
    });

    it('should describe a page of conversations without creation date, the excerpt marked untrusted', () => {
      // Given / When
      const entry = get(props(okSchema(LIST)).items, 'items');
      const lastMessage = props(entry).lastMessage;

      // Then
      expect(Object.keys(props(entry)).sort()).toEqual(['buyer', 'id', 'lastMessage', 'listingId']);
      expect(Object.keys(props(lastMessage)).sort()).toEqual(['createdAt', 'excerpt', 'from']);
      expect(get(props(lastMessage).from, 'enum')).toEqual(['SELLER', 'BUYER']);
      expect(String(get(props(lastMessage).excerpt, 'description'))).toMatch(
        /non fiable|untrusted/i,
      );
    });

    it('should describe the messages and attachments of one conversation, the text marked untrusted', () => {
      // Given / When
      const schema = okSchema(ONE);
      const entry = get(props(schema).messages, 'items');
      const attachment = get(props(entry).attachments, 'items');

      // Then
      expect(Object.keys(props(schema)).sort()).toEqual(['buyer', 'id', 'messages']);
      expect(Object.keys(props(entry)).sort()).toEqual([
        'attachments',
        'createdAt',
        'from',
        'id',
        'text',
      ]);
      expect(String(get(props(entry).text, 'description'))).toMatch(/non fiable|untrusted/i);
      expect(get(props(attachment).type, 'enum')).toEqual(['IMAGE', 'PDF', 'DOC', 'TXT', 'OTHER']);
      expect(JSON.stringify(props(attachment).url)).toContain('null');
      expect(parameter(ONE, 'conversationId').in).toBe('path');
    });

    it.each([LIST, ONE])('should list the eBay and scope codes on %s', (label) => {
      // Given / When
      const codes = errorCodes(find(label));

      // Then
      expect(codes).toEqual(
        expect.arrayContaining([
          'NOT_FOUND',
          'EBAY_SCOPE_MISSING',
          'EBAY_AUTH_REQUIRED',
          'EBAY_API_ERROR',
          'EBAY_RATE_LIMIT',
        ]),
      );
    });

    it('should list CONVERSATION_TOO_LARGE under 422 on one conversation', () => {
      // Given / When
      const [, response] = responsesOf(find(ONE)).find(([status]) => status === '422') ?? [];

      // Then
      expect(get(response, 'x-error-codes')).toContain('CONVERSATION_TOO_LARGE');
    });
  });
});
