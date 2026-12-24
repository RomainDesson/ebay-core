import { AppError } from '../../errors';
import { type EbayApiClient, invalidResponse } from '../ebayApi';
import { GRAPHQL_OPERATIONS } from './operations';

export type GraphqlOperation = keyof typeof GRAPHQL_OPERATIONS;

const PRODUCTION_URL = 'https://graphqlapi.ebay.com/graphql';
const SANDBOX_URL = 'https://graphqlapi.sandbox.ebay.com/graphql';
const TIMEOUT_MS = 30_000;
const LANGUAGE = 'fr-FR';

const REQUEST_KEYS = JSON.stringify(['query', 'operationName', 'variables']);
const IDEMPOTENCY_KEY = /^[0-9A-F]{32}$/;
const ERROR_CODE = /^[A-Z_]{1,64}$/;

type GraphqlAnswer = { data?: unknown; errors?: unknown };

type GraphqlError = { extensions?: { errorCode?: unknown } | null } | null;

const matches = (pattern: RegExp, value: unknown): value is string =>
  typeof value === 'string' && pattern.test(value);

/** Own property only: an inherited one is not in the text sent. */
const own = (value: unknown, key: string): unknown =>
  Object.hasOwn(Object(value), key) ? (value as Record<string, unknown>)[key] : undefined;

const isAllowed = (body: string): boolean => {
  const parsed: unknown = JSON.parse(body);
  // Only the canonical text: a field written twice could be read differently by eBay.
  if (JSON.stringify(parsed) !== body) return false;
  const input = own(own(parsed, 'variables'), 'input');
  return (
    JSON.stringify(Object.keys(Object(parsed))) === REQUEST_KEYS &&
    Object.entries(GRAPHQL_OPERATIONS).some(
      ([name, document]) =>
        own(parsed, 'operationName') === name && own(parsed, 'query') === document,
    ) &&
    own(own(input, 'options'), 'operationMode') === 'VALIDATE' &&
    matches(IDEMPOTENCY_KEY, own(input, 'idempotencyKey'))
  );
};

/**
 * Main barrier against publishing: eBay's createListing publishes unless told to validate.
 * Checks the exact text to send; the error never carries any of it.
 */
export function assertAllowedRequest(body: string): void {
  let allowed = false;
  try {
    allowed = isAllowed(body);
  } catch {
    // Not JSON: refused below, without the parser's message, which quotes the text.
  }
  if (!allowed) throw new AppError('INTERNAL_ERROR', 'GraphQL request refused before sending');
}

/** Only eBay's error code, when it looks like one: never its message, path nor answer. */
const graphqlFailure = (errors: GraphqlError[]): AppError => {
  const codes = errors.map((error) => error?.extensions?.errorCode);
  if (codes.includes('RATE_LIMITED')) {
    return new AppError('EBAY_RATE_LIMIT', 'eBay rate limit reached');
  }
  const code = matches(ERROR_CODE, codes[0]) ? codes[0] : 'unknown';
  return new AppError('EBAY_API_ERROR', `eBay GraphQL request failed (${code})`);
};

const dataOf = (body: unknown): Record<string, unknown> | null => {
  const { data } = Object(body) as GraphqlAnswer;
  return typeof data === 'object' ? (data as Record<string, unknown> | null) : null;
};

/**
 * Sends one operation of the closed list and returns its raw `data`. `inspect` sees any data
 * received, even partial or with an HTTP error, before the errors are translated: what it throws wins.
 */
export async function callGraphql(
  client: EbayApiClient,
  operation: GraphqlOperation,
  variables: Record<string, unknown>,
  inspect?: (data: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  // Serialized once: the text checked is the text sent.
  const body = JSON.stringify({
    query: GRAPHQL_OPERATIONS[operation],
    operationName: operation,
    variables,
  });
  assertAllowedRequest(body);

  const inspected = (received: unknown) => {
    const data = dataOf(received);
    if (data) inspect?.(data);
    return data;
  };

  // One attempt here; the caller must use withAccount(…, { write: true }) or a 401 is replayed.
  const request = client.req.post(client.config.sandbox ? SANDBOX_URL : PRODUCTION_URL, body, {
    headers: {
      Authorization: `Bearer ${client.OAuth2.getUserAccessToken()}`,
      'X-EBAY-C-MARKETPLACE-ID': client.config.marketplaceId,
      'Content-Type': 'application/json',
      'Accept-Language': LANGUAGE,
      'Content-Language': LANGUAGE,
    },
    timeout: TIMEOUT_MS,
    maxRedirects: 0,
  });

  const response = await request.catch((error: unknown) => {
    inspected(Object(Object(error).response).data);
    throw error;
  });

  const data = inspected(response.data);
  const errors = [(Object(response.data) as GraphqlAnswer).errors ?? []].flat() as GraphqlError[];
  if (errors.length > 0) throw graphqlFailure(errors);
  if (!data) throw invalidResponse('no GraphQL data');
  return data;
}
