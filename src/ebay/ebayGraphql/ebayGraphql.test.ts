import { inspect as dump } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { AppError, createLogSerializer } from '../../errors';
import type { Account, AccountStore } from '../../store/accountStore';
import type { TokenStore } from '../../store/tokenStore';
import { EBAY_CONFIG } from '../../testing/fixtures';
import { createEbayApi, type EbayHttpRequest } from '../ebayApi';
import { createEbayClientFactory } from '../ebayClient';
import { redactEbayError } from '../ebayErrors';
import { assertAllowedRequest, callGraphql, type GraphqlOperation } from '.';
import { GRAPHQL_OPERATIONS } from './operations';

const NOW = 1_800_000_000_000;
const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';
const ACCESS_TOKEN = 'test-access-token';
const MARKER = 'SECRET_BODY_MARKER';
const KEY = '0123456789ABCDEF0123456789ABCDEF';
const SANDBOX_URL = 'https://graphqlapi.sandbox.ebay.com/graphql';
const PRODUCTION_URL = 'https://graphqlapi.ebay.com/graphql';

const EXPECTED_DOCUMENT = `
mutation ValidateListing($input: CreateListingInput!) {
  createListing(input: $input) {
    __typename
    ... on CreateListingValidationSuccess {
      listing { listingId }
      listingFees {
        listingFeeType
        feeAmount { value currency }
        promotionalDiscount { value currency }
      }
      warnings { ...WarningFields }
    }
    ... on CreateListingValidationError {
      errorCode
      errorMessage
      violations {
        violationCode
        violationDescription
        inputPath
        additionalInformation { name value }
      }
      warnings { ...WarningFields }
    }
    ... on CreateListingSuccess {
      listing { listingId }
    }
  }
}
fragment WarningFields on ListingWarning {
  warningCode
  warningMessage
  additionalInformation { name value }
  ... on ListingValidationWarning { inputPath }
}
`;

const REFUSAL = 'GraphQL request refused before sending';

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

const input = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  idempotencyKey: KEY,
  marketplace: 'EBAY_FR',
  options: { operationMode: 'VALIDATE' },
  sku: 'TEST-SKU-001',
  product: { title: 'Alternateur exemple' },
  ...overrides,
});

const variables = (overrides: Record<string, unknown> = {}) => ({ input: input(overrides) });

const DATA = {
  createListing: {
    __typename: 'CreateListingValidationSuccess',
    listing: { listingId: '0' },
    listingFees: [],
    warnings: null,
  },
};

const fakeRequest = () => {
  const request = {
    instance: {},
    get: jest.fn().mockRejectedValue(new Error('unexpected get')),
    post: jest.fn().mockResolvedValue({ status: 200, data: { data: DATA } }),
    postForm: jest.fn().mockRejectedValue(new Error('unexpected postForm')),
    put: jest.fn().mockRejectedValue(new Error('unexpected put')),
    delete: jest.fn().mockRejectedValue(new Error('unexpected delete')),
  };
  return request as typeof request & EbayHttpRequest;
};

const setup = ({ sandbox = true } = {}) => {
  const request = fakeRequest();
  const client = createEbayApi({ ...EBAY_CONFIG, sandbox }, { marketplaceId: 'EBAY_FR', request });
  client.OAuth2.setCredentials({ access_token: ACCESS_TOKEN, refresh_token: 'the-refresh' });
  return { client, request };
};

/** A client factory over one CONNECTED account, to run the call as the gateway does. */
const setupFactory = () => {
  const account: Account = {
    id: ACCOUNT_ID,
    label: 'Shop',
    status: 'CONNECTED',
    ebayUserId: 'ebay-user-1',
    marketplaceId: 'EBAY_FR',
    scopes: [],
    createdAt: new Date(NOW - 1000),
  };
  const tokenStore = {
    get: jest.fn().mockResolvedValue({
      accessToken: ACCESS_TOKEN,
      accessTokenExpiresAt: new Date(NOW + 3_600_000),
      refreshToken: 'the-refresh',
      refreshTokenExpiresAt: new Date(NOW + 86_400_000),
    }),
    replace: jest.fn().mockResolvedValue(true),
  } satisfies TokenStore;
  const accountStore = {
    get: jest.fn().mockResolvedValue(account),
    markNeedsReauth: jest.fn().mockResolvedValue(true),
  } satisfies Pick<AccountStore, 'get' | 'markNeedsReauth'>;
  const request = fakeRequest();
  request.postForm.mockResolvedValue({ data: { access_token: 'new-access', expires_in: 7200 } });
  const factory = createEbayClientFactory({
    config: EBAY_CONFIG,
    tokenStore,
    accountStore,
    request,
    now: () => NOW,
  });
  const validate = () =>
    factory.withAccount(
      ACCOUNT_ID,
      (client) => callGraphql(client, 'ValidateListing', variables()),
      { write: true },
    );
  return { validate, request, accountStore };
};

const httpError = (status: number | undefined, code = 'ERR_BAD_RESPONSE') => {
  const config = {
    headers: new AxiosHeaders({ Authorization: `Bearer ${ACCESS_TOKEN}` }),
    data: MARKER,
  } as InternalAxiosRequestConfig;
  const response =
    status === undefined
      ? undefined
      : {
          status,
          statusText: '',
          headers: {},
          config,
          data: { errors: [{ errorId: 1001, domain: 'OAuth', message: MARKER }] },
        };
  return new AxiosError('request failed', code, config, {}, response);
};

const rejectionOf = async (promise: Promise<unknown>): Promise<AppError> => {
  try {
    await promise;
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the promise to reject');
};

const serialize = createLogSerializer([redactEbayError]);
const logged = (error: unknown) => JSON.stringify(serialize(error));

const sentBody = (request: ReturnType<typeof fakeRequest>) =>
  JSON.parse(request.post.mock.calls[0][1] as string);

/** Runs `run` while every object inherits `name`; the prototype is always restored. */
const whileInheriting = async <T>(
  name: string,
  value: unknown,
  run: () => T,
): Promise<Awaited<T>> => {
  Object.defineProperty(Object.prototype, name, { value, writable: true, configurable: true });
  try {
    return await run();
  } finally {
    Reflect.deleteProperty(Object.prototype, name);
  }
};

/** A refusal says why and nothing of the request: no detail, no cause. */
const expectBareRefusal = (error: AppError) => {
  expect(error).toBeInstanceOf(AppError);
  expect(error.code).toBe('INTERNAL_ERROR');
  expect(error.message).toBe(REFUSAL);
  expect(error.details).toBeUndefined();
  expect(error.cause).toBeUndefined();
};

/** Each level of the request, missing from it but inherited from Object.prototype. */
const INHERITED: [string, unknown, Record<string, unknown>][] = [
  ['variables', { input: input() }, {}],
  ['input', input(), { variables: {} }],
  ['options', { operationMode: 'VALIDATE' }, { variables: variables({ options: undefined }) }],
  ['operationMode', 'VALIDATE', { variables: variables({ options: {} }) }],
  ['idempotencyKey', KEY, { variables: variables({ idempotencyKey: undefined }) }],
];

/** The exact text of a request: the given parts over a valid one. */
const bodyWith = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    query: GRAPHQL_OPERATIONS.ValidateListing,
    operationName: 'ValidateListing',
    variables: variables(),
    ...overrides,
  });

const REFUSED_VARIABLES: [string, () => Record<string, unknown>][] = [
  ['mode EXECUTE', () => variables({ options: { operationMode: 'EXECUTE' } })],
  ['mode in lower case', () => variables({ options: { operationMode: 'validate' } })],
  ['mode in mixed case', () => variables({ options: { operationMode: 'Validate' } })],
  ['mode with a space', () => variables({ options: { operationMode: 'VALIDATE ' } })],
  ['mode empty', () => variables({ options: { operationMode: '' } })],
  ['mode null', () => variables({ options: { operationMode: null } })],
  ['mode in a list', () => variables({ options: { operationMode: ['VALIDATE'] } })],
  ['mode absent', () => variables({ options: {} })],
  ['options absent', () => variables({ options: undefined })],
  ['options null', () => variables({ options: null })],
  ['input absent', () => ({})],
  ['input null', () => ({ input: null })],
  [
    'mode only at the root of the variables',
    () => ({ ...variables({ options: undefined }), options: { operationMode: 'VALIDATE' } }),
  ],
  [
    'mode only beside the input',
    () => ({ ...variables({ options: undefined }), operationMode: 'VALIDATE' }),
  ],
  ['mode only outside options', () => variables({ options: undefined, operationMode: 'VALIDATE' })],
  [
    'EXECUTE in options with VALIDATE elsewhere',
    () => variables({ options: { operationMode: 'EXECUTE' }, operationMode: 'VALIDATE' }),
  ],
  [
    'options that serialize differently from what they show',
    () =>
      variables({
        options: { operationMode: 'VALIDATE', toJSON: () => ({ operationMode: 'EXECUTE' }) },
      }),
  ],
  [
    'a mode that only reads VALIDATE after the body is written',
    () => {
      let reads = 0;
      return variables({
        options: {
          get operationMode() {
            reads += 1;
            return reads === 1 ? 'EXECUTE' : 'VALIDATE';
          },
        },
      });
    },
  ],
  ['idempotency key absent', () => variables({ idempotencyKey: undefined })],
  ['idempotency key null', () => variables({ idempotencyKey: null })],
  ['idempotency key in lower case', () => variables({ idempotencyKey: KEY.toLowerCase() })],
  ['idempotency key too short', () => variables({ idempotencyKey: KEY.slice(1) })],
  ['idempotency key too long', () => variables({ idempotencyKey: `${KEY}0` })],
  ['idempotency key not hexadecimal', () => variables({ idempotencyKey: `G${KEY.slice(1)}` })],
  ['idempotency key in a list', () => variables({ idempotencyKey: [KEY] })],
];

const DOCUMENT = () => GRAPHQL_OPERATIONS.ValidateListing as string;

const REFUSED_BODIES: [string, () => string][] = [
  ['a free document', () => bodyWith({ query: '{ listing { listingId } }' })],
  ['a modified document', () => bodyWith({ query: `${DOCUMENT()} ` })],
  [
    'a second operation added to the document',
    () => bodyWith({ query: `${DOCUMENT()}\nmutation Other { __typename }` }),
  ],
  ['no document', () => bodyWith({ query: undefined })],
  ['a wrong operationName', () => bodyWith({ operationName: 'Other' })],
  ['no operationName', () => bodyWith({ operationName: undefined })],
  ['an unknown field beside the three expected', () => bodyWith({ extensions: {} })],
  [
    'the mode written twice, EXECUTE first',
    () =>
      bodyWith().replace(
        '"operationMode":"VALIDATE"',
        '"operationMode":"EXECUTE","operationMode":"VALIDATE"',
      ),
  ],
  [
    'options written twice, the first without a mode',
    () => bodyWith().replace('"options":', '"options":{},"options":'),
  ],
  [
    'the document written twice',
    () => bodyWith().replace('{"query":', '{"query":"mutation Other { a }","query":'),
  ],
  ['a text that is not JSON', () => 'mutation'],
  ['JSON that is not an object', () => 'null'],
];

describe('callGraphql', () => {
  describe('operations', () => {
    it('should only offer ValidateListing, with the expected document', () => {
      // Given
      const operations = GRAPHQL_OPERATIONS;

      // When
      const names = Object.keys(operations);

      // Then
      expect(names).toEqual(['ValidateListing']);
      expect(collapse(operations.ValidateListing)).toBe(collapse(EXPECTED_DOCUMENT));
    });
  });

  describe('the request sent', () => {
    it('should post once the document, its name and the variables, in VALIDATE mode', async () => {
      // Given
      const { client, request } = setup();

      // When
      const data = await callGraphql(client, 'ValidateListing', variables());

      // Then
      expect(data).toEqual(DATA);
      expect(request.post).toHaveBeenCalledTimes(1);
      expect(typeof request.post.mock.calls[0][1]).toBe('string');
      expect(sentBody(request)).toEqual({
        query: GRAPHQL_OPERATIONS.ValidateListing,
        operationName: 'ValidateListing',
        variables: variables(),
      });
      expect(sentBody(request).variables.input.options).toEqual({ operationMode: 'VALIDATE' });
      expect(request.get).not.toHaveBeenCalled();
      expect(request.postForm).not.toHaveBeenCalled();
    });

    it.each([
      ['sandbox', true, SANDBOX_URL],
      ['production', false, PRODUCTION_URL],
    ])('should use the %s address', async (_, sandbox, url) => {
      // Given
      const { client, request } = setup({ sandbox });

      // When
      await callGraphql(client, 'ValidateListing', variables());

      // Then
      expect(request.post.mock.calls[0][0]).toBe(url);
    });

    it('should send the token, marketplace and language headers, with a 30 s timeout and no redirect', async () => {
      // Given
      const { client, request } = setup();

      // When
      await callGraphql(client, 'ValidateListing', variables());

      // Then
      const config = request.post.mock.calls[0][2];
      expect(config.headers).toEqual(
        expect.objectContaining({
          Authorization: `Bearer ${ACCESS_TOKEN}`,
          'X-EBAY-C-MARKETPLACE-ID': 'EBAY_FR',
          'Content-Type': 'application/json',
          'Accept-Language': 'fr-FR',
          'Content-Language': 'fr-FR',
        }),
      );
      expect(config.timeout).toBe(30_000);
      expect(config.maxRedirects).toBe(0);
    });
  });

  describe('guard before sending', () => {
    it.each(REFUSED_VARIABLES)('should refuse %s without any request', async (_, refused) => {
      // Given
      const { client, request } = setup();

      // When
      const error = await rejectionOf(callGraphql(client, 'ValidateListing', refused()));

      // Then
      expectBareRefusal(error);
      expect(logged(error)).not.toContain(ACCESS_TOKEN);
      expect(request.post).not.toHaveBeenCalled();
    });

    it.each([
      'PublishListing',
      'mutation Free { endListing { __typename } }',
      'toString',
      '__proto__',
    ])('should refuse the operation "%s", not in the list, without any request', async (name) => {
      // Given
      const { client, request } = setup();

      // When
      const error = await rejectionOf(callGraphql(client, name as GraphqlOperation, variables()));

      // Then
      expect(error.code).toBe('INTERNAL_ERROR');
      expect(request.post).not.toHaveBeenCalled();
    });

    it('should send the very text it checked when a property changes afterwards', async () => {
      // Given
      const { client, request } = setup();
      let reads = 0;
      const options = {
        get operationMode() {
          reads += 1;
          return reads === 1 ? 'VALIDATE' : 'EXECUTE';
        },
      };

      // When
      await callGraphql(client, 'ValidateListing', variables({ options }));

      // Then
      expect(request.post).toHaveBeenCalledTimes(1);
      expect(sentBody(request).variables.input.options).toEqual({ operationMode: 'VALIDATE' });
      expect(request.post.mock.calls[0][1]).not.toContain('EXECUTE');
    });

    it.each(REFUSED_BODIES)('should refuse %s', async (_, body) => {
      // Given
      const text = body();

      // When
      const error = await rejectionOf((async () => assertAllowedRequest(text))());

      // Then
      expectBareRefusal(error);
    });

    it.each(INHERITED)(
      'should refuse %s inherited from Object.prototype, without any request',
      async (name, value, parts) => {
        // Given
        const { client, request } = setup();
        const sent = parts.variables as Record<string, unknown>;

        // When
        const outcome = await whileInheriting(name, value, () =>
          callGraphql(client, 'ValidateListing', sent).then(
            () => 'sent',
            (error: AppError) => error.message,
          ),
        );

        // Then
        expect(request.post).not.toHaveBeenCalled();
        expect(outcome).toBe(REFUSAL);
      },
    );

    it.each(INHERITED)(
      'should refuse a text lacking %s even when Object.prototype has it',
      async (name, value, parts) => {
        // Given
        const text = bodyWith({ variables: undefined, ...parts });

        // When
        const check = whileInheriting(name, value, () => assertAllowedRequest(text));

        // Then
        await expect(check).rejects.toThrow(REFUSAL);
      },
    );

    it('should keep accepting only its own documents after an attempt to change the list', async () => {
      // Given
      const list = GRAPHQL_OPERATIONS as unknown as Record<string, string>;
      const document = list.ValidateListing;
      const other = 'mutation Other { endListing { __typename } }';

      try {
        // When
        Reflect.set(list, 'ValidateListing', other);
        Reflect.set(list, 'Other', other);

        // Then
        expect(Object.isFrozen(GRAPHQL_OPERATIONS)).toBe(true);
        expect(() => assertAllowedRequest(bodyWith({ query: other }))).toThrow(REFUSAL);
        expect(() =>
          assertAllowedRequest(bodyWith({ query: other, operationName: 'Other' })),
        ).toThrow(REFUSAL);
        expect(() => assertAllowedRequest(bodyWith({ query: document }))).not.toThrow();
      } finally {
        Reflect.set(list, 'ValidateListing', document);
        Reflect.deleteProperty(list, 'Other');
      }
    });
  });

  describe('GraphQL errors (HTTP 200)', () => {
    const graphqlError = (extensions?: Record<string, unknown>) => ({
      message: MARKER,
      path: ['createListing', MARKER],
      extensions,
    });

    const failureOf = async (body: unknown) => {
      const { client, request } = setup();
      request.post.mockResolvedValue({ status: 200, data: body });
      const error = await rejectionOf(callGraphql(client, 'ValidateListing', variables()));
      expect(request.post).toHaveBeenCalledTimes(1);
      expect(dump(error, { depth: Infinity, showHidden: true })).not.toContain(MARKER);
      expect(logged(error)).not.toContain(MARKER);
      expect(logged(error)).not.toContain(ACCESS_TOKEN);
      return error;
    };

    it.each([
      ['alone', [graphqlError({ errorCode: 'RATE_LIMITED' })]],
      [
        'among other errors',
        [
          graphqlError({ errorCode: 'BAD_INPUT_VALUE' }),
          graphqlError({ errorCode: 'RATE_LIMITED' }),
        ],
      ],
    ])('should translate RATE_LIMITED %s into EBAY_RATE_LIMIT', async (_, errors) => {
      // Given
      const body = { data: { createListing: null }, errors };

      // When
      const error = await failureOf(body);

      // Then
      expect(error.code).toBe('EBAY_RATE_LIMIT');
    });

    it.each(['BAD_INPUT_VALUE', 'PERSONAL_DATA_TRANSFER_THRESHOLD_REACHED'])(
      'should translate %s into EBAY_API_ERROR naming the code',
      async (errorCode) => {
        // Given
        const body = { data: null, errors: [graphqlError({ errorCode })] };

        // When
        const error = await failureOf(body);

        // Then
        expect(error.code).toBe('EBAY_API_ERROR');
        expect(error.message).toBe(`eBay GraphQL request failed (${errorCode})`);
      },
    );

    it.each([
      ['no extensions', undefined],
      ['no error code', { code: 215001 }],
      ['a free text as code', { errorCode: 'secret body marker' }],
      ['a code too long', { errorCode: 'A'.repeat(65) }],
      ['a code that is not a text', { errorCode: 12 }],
    ])('should name the code "unknown" with %s', async (_, extensions) => {
      // Given
      const body = { data: null, errors: [graphqlError(extensions)] };

      // When
      const error = await failureOf(body);

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expect(error.message).toBe('eBay GraphQL request failed (unknown)');
    });

    it('should reject partial data that comes with errors', async () => {
      // Given
      const body = { data: DATA, errors: [graphqlError({ errorCode: 'FORBIDDEN' })] };

      // When
      const error = await failureOf(body);

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
    });

    it.each([
      ['no data', {}],
      ['null data', { data: null }],
      ['data that is not an object', { data: MARKER }],
      ['a body that is not JSON', `<html>${MARKER}</html>`],
      ['an empty body', undefined],
    ])('should reject %s without errors with EBAY_API_ERROR', async (_, body) => {
      // Given
      const answer = body;

      // When
      const error = await failureOf(answer);

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
    });
  });

  describe('inspect', () => {
    it('should give the data of a successful answer to inspect', async () => {
      // Given
      const { client } = setup();
      const inspect = jest.fn();

      // When
      await callGraphql(client, 'ValidateListing', variables(), inspect);

      // Then
      expect(inspect).toHaveBeenCalledWith(DATA);
    });

    it.each(['FORBIDDEN', 'RATE_LIMITED'])(
      'should run inspect before translating a %s error, its own error winning',
      async (errorCode) => {
        // Given
        const { client, request } = setup();
        request.post.mockResolvedValue({
          status: 200,
          data: { data: DATA, errors: [{ extensions: { errorCode } }] },
        });
        const found = new AppError('EBAY_CONFLICT', 'found by inspect');
        const inspect = jest.fn(() => {
          throw found;
        });

        // When
        const error = await rejectionOf(
          callGraphql(client, 'ValidateListing', variables(), inspect),
        );

        // Then
        expect(inspect).toHaveBeenCalledWith(DATA);
        expect(error).toBe(found);
      },
    );
  });

  describe('never replayed (withAccount, write)', () => {
    it('should post once on a 401, refresh once and give EBAY_AUTH_EXPIRED', async () => {
      // Given
      const { validate, request, accountStore } = setupFactory();
      request.post.mockRejectedValue(httpError(401));

      // When
      const error = await rejectionOf(validate());

      // Then
      expect(error.code).toBe('EBAY_AUTH_EXPIRED');
      expect(request.post).toHaveBeenCalledTimes(1);
      expect(request.postForm).toHaveBeenCalledTimes(1);
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
      expect(logged(error)).not.toContain(MARKER);
      expect(logged(error)).not.toContain(ACCESS_TOKEN);
    });

    it.each([
      ['a timeout', undefined, 'ECONNABORTED', 'EBAY_API_ERROR'],
      ['a cut connection', undefined, 'ECONNRESET', 'EBAY_API_ERROR'],
      ['a redirect', 307, 'ERR_FR_TOO_MANY_REDIRECTS', 'EBAY_API_ERROR'],
      ['a 422 (query too complex)', 422, 'ERR_BAD_REQUEST', 'EBAY_API_ERROR'],
      ['a 429', 429, 'ERR_BAD_REQUEST', 'EBAY_RATE_LIMIT'],
      ['a 500', 500, 'ERR_BAD_RESPONSE', 'EBAY_API_ERROR'],
    ])(
      'should post once on %s, leaving the account as it is',
      async (_, status, code, expected) => {
        // Given
        const { validate, request, accountStore } = setupFactory();
        request.post.mockRejectedValue(httpError(status, code));

        // When
        const error = await rejectionOf(validate());

        // Then
        expect(error.code).toBe(expected);
        expect(request.post).toHaveBeenCalledTimes(1);
        expect(request.postForm).not.toHaveBeenCalled();
        expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
        expect(logged(error)).not.toContain(MARKER);
        expect(logged(error)).not.toContain(ACCESS_TOKEN);
      },
    );

    it('should post once on a GraphQL FORBIDDEN error, leaving the account as it is', async () => {
      // Given
      const { validate, request, accountStore } = setupFactory();
      request.post.mockResolvedValue({
        status: 200,
        data: { data: null, errors: [{ extensions: { errorCode: 'FORBIDDEN' } }] },
      });

      // When
      const error = await rejectionOf(validate());

      // Then
      expect(error.code).toBe('EBAY_API_ERROR');
      expect(request.post).toHaveBeenCalledTimes(1);
      expect(request.postForm).not.toHaveBeenCalled();
      expect(accountStore.markNeedsReauth).not.toHaveBeenCalled();
    });
  });
});
