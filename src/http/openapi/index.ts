import { z } from 'zod';
import {
  accountDetailsSchema,
  accountSummarySchema,
  conversationDetailsSchema,
  conversationSchema,
  feedbackSchema,
  listingContentSchema,
  listingDetailsSchema,
  listingValidationSchema,
  messageSentSchema,
  orderDetailsSchema,
  orderListItemSchema,
  orderSchema,
  pageSchema,
  sellerIdentitySchema,
} from '../../contract';
import type { ErrorCode } from '../../errors';
import { labelSchema, returnUrlSchema } from '../../services/accountService/schemas';
import { listFeedbackQuerySchema } from '../../services/feedbackService/schemas';
import { idempotencyKeySchema } from '../../services/idempotency/schemas';
import {
  endListingSchema,
  getListingQuerySchema,
  itemIdSchema,
  listListingsQuerySchema,
  skuSchema,
  updateListingSchema,
  validateListingSchema,
} from '../../services/listingService/schemas';
import {
  conversationIdSchema,
  listConversationsQuerySchema,
  listOrdersQuerySchema,
  orderIdSchema,
  sendMessageSchema,
  shipOrderSchema,
} from '../../services/orderService/schemas';
import { paginationSchema } from '../../services/pagination';
import { accountIdSchema } from '../../validation';
import { PUBLIC_ROUTES } from '../app';
import { HTTP_STATUS_BY_CODE } from '../errorStatus';

/** Version of the REST contract (semver). */
const API_VERSION = '1.19.0';

type Method = 'get' | 'post' | 'patch' | 'delete';

type RouteSpec = {
  method: Method;
  /** OpenAPI form: /accounts/{id}. */
  path: string;
  operationId: string;
  summary: string;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** 200 response: JSON schema, or an HTML page for routes opened in a browser. */
  response: z.ZodType | 'html';
  /** 303 to a URL given in `Location` (OAuth callback with a return URL). */
  redirect?: string;
  /** Codes specific to the route; the common ones are added by `commonErrors`. */
  errors: ErrorCode[];
  /** Idempotency-Key header (non-idempotent eBay writes): optional, or required. */
  idempotent?: 'optional' | 'required';
};

const PATH_PARAMS: Record<string, { schema: z.ZodType; description: string }> = {
  id: { schema: accountIdSchema, description: 'Account id; malformed → NOT_FOUND' },
  itemId: { schema: itemIdSchema, description: 'eBay item id; malformed → NOT_FOUND' },
  sku: { schema: skuSchema, description: 'Variation SKU; malformed → NOT_FOUND' },
  orderId: { schema: orderIdSchema, description: 'eBay order id; malformed → NOT_FOUND' },
  conversationId: {
    schema: conversationIdSchema,
    description: 'eBay conversation id; malformed → NOT_FOUND',
  },
};

const EBAY_READ: ErrorCode[] = [
  'EBAY_AUTH_REQUIRED',
  'EBAY_AUTH_EXPIRED',
  'EBAY_API_ERROR',
  'EBAY_RATE_LIMIT',
];
// Trading answers a refused request in HTTP 200 + Ack Failure: reads included (listings).
const TRADING_READ: ErrorCode[] = [...EBAY_READ, 'EBAY_REQUEST_REJECTED'];
const EBAY_WRITE: ErrorCode[] = [...EBAY_READ, 'EBAY_CONFLICT', 'EBAY_REQUEST_REJECTED'];
const BODY_ERRORS: ErrorCode[] = [
  'VALIDATION_ERROR',
  'INVALID_JSON',
  'BAD_REQUEST',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
];

const labelBody = z.object({ label: labelSchema });
const returnUrl = returnUrlSchema.optional();
const authUrl = z.string().describe('eBay page the seller opens to connect the account');

const ROUTES: RouteSpec[] = [
  {
    method: 'get',
    path: '/health',
    operationId: 'getHealth',
    summary: 'Liveness probe, no data',
    response: z.object({ status: z.literal('ok') }),
    errors: [],
  },
  {
    method: 'get',
    path: '/auth/ebay/callback',
    operationId: 'completeEbayAuthorization',
    summary: 'eBay redirects the seller here after login; answers an HTML page',
    query: z.object({
      code: z.string().optional().describe('Authorization code sent by eBay'),
      state: z.string().optional().describe('Signed state of the authorization URL'),
      error: z.string().optional().describe('Set by eBay instead of code on refusal or failure'),
    }),
    response: 'html',
    redirect:
      'With a return URL signed in the state: the return URL plus accountId, result (connected or error) and, on error, code',
    errors: [
      'VALIDATION_ERROR',
      'NOT_FOUND',
      'ACCOUNT_ALREADY_CONNECTED',
      'EBAY_ACCOUNT_MISMATCH',
      'EBAY_ACCOUNT_ALREADY_LINKED',
      ...EBAY_READ,
    ],
  },
  {
    method: 'post',
    path: '/accounts',
    operationId: 'createAccount',
    summary: 'Creates a PENDING account and returns the eBay URL to connect it',
    body: labelBody.extend({ returnUrl }),
    response: z.object({ account: accountSummarySchema, authUrl }),
    errors: [],
  },
  {
    method: 'get',
    path: '/accounts',
    operationId: 'listAccounts',
    summary: 'One page of accounts',
    query: paginationSchema,
    response: pageSchema(accountSummarySchema),
    errors: ['VALIDATION_ERROR'],
  },
  {
    method: 'get',
    path: '/accounts/{id}',
    operationId: 'getAccount',
    summary: 'One account, with the expiry of its refresh token',
    response: accountDetailsSchema,
    errors: [],
  },
  {
    method: 'patch',
    path: '/accounts/{id}',
    operationId: 'renameAccount',
    summary: 'Renames an account',
    body: labelBody,
    response: accountSummarySchema,
    errors: [],
  },
  {
    method: 'delete',
    path: '/accounts/{id}',
    operationId: 'deleteAccount',
    summary: 'Deletes an account and its tokens',
    response: z.object({ id: z.uuid(), deleted: z.literal(true) }),
    errors: [],
  },
  {
    method: 'post',
    path: '/accounts/{id}/reauth',
    operationId: 'reauthorizeAccount',
    summary: 'New authorization URL: PENDING, NEEDS_REAUTH, or CONNECTED account lacking a scope',
    body: z.object({ returnUrl }),
    response: z.object({ authUrl }),
    errors: ['ACCOUNT_ALREADY_CONNECTED'],
  },
  {
    method: 'get',
    path: '/accounts/{id}/me',
    operationId: 'getSellerIdentity',
    summary: 'Identity of the seller, read from eBay',
    response: sellerIdentitySchema,
    errors: EBAY_READ,
  },
  {
    method: 'get',
    path: '/accounts/{id}/listings',
    operationId: 'listListings',
    summary: 'One page of active or ended listings, optionally searched by title or SKU',
    query: listListingsQuerySchema,
    response: pageSchema(listingDetailsSchema),
    errors: ['VALIDATION_ERROR', 'LISTING_SEARCH_TOO_LARGE', ...TRADING_READ],
  },
  {
    method: 'get',
    path: '/accounts/{id}/listings/{itemId}',
    operationId: 'getListing',
    summary:
      "One listing of the seller, active or ended, with its description and specifics; another seller's is NOT_FOUND",
    query: getListingQuerySchema,
    response: listingContentSchema,
    errors: ['VALIDATION_ERROR', ...TRADING_READ],
  },
  {
    method: 'patch',
    path: '/accounts/{id}/listings/{itemId}',
    operationId: 'updateListing',
    summary: 'Changes the price and/or quantity of a listing; never replayed',
    idempotent: 'optional',
    body: updateListingSchema,
    response: listingDetailsSchema,
    errors: [...EBAY_WRITE, 'LISTING_ENDED', 'LISTING_HAS_VARIATIONS'],
  },
  {
    method: 'patch',
    path: '/accounts/{id}/listings/{itemId}/variations/{sku}',
    operationId: 'updateVariation',
    summary: 'Changes the price and/or quantity of one variation; never replayed',
    idempotent: 'optional',
    body: updateListingSchema,
    response: listingDetailsSchema,
    errors: [...EBAY_WRITE, 'LISTING_ENDED'],
  },
  {
    method: 'post',
    path: '/accounts/{id}/listings/{itemId}/end',
    operationId: 'endListing',
    summary: 'Ends a listing early; an already ended listing answers 200 without any write',
    body: endListingSchema,
    response: listingDetailsSchema,
    errors: EBAY_WRITE,
  },
  {
    method: 'post',
    path: '/accounts/{id}/listings/validate',
    operationId: 'validateListing',
    summary:
      'eBay checks a listing before its creation on the account; nothing is published, never replayed',
    body: validateListingSchema,
    response: listingValidationSchema,
    errors: [
      ...EBAY_WRITE,
      'EBAY_SCOPE_MISSING',
      'BUSINESS_POLICY_NOT_FOUND',
      'LISTING_ENDED',
      'LISTING_HAS_VARIATIONS',
      'LISTING_NOT_SUPPORTED',
      'LISTING_UNEXPECTEDLY_CREATED',
    ],
  },
  {
    method: 'get',
    path: '/accounts/{id}/orders',
    operationId: 'listOrders',
    summary: 'One page of orders of the seller',
    query: listOrdersQuerySchema,
    response: pageSchema(orderListItemSchema),
    errors: ['VALIDATION_ERROR', ...EBAY_READ],
  },
  {
    method: 'get',
    path: '/accounts/{id}/orders/{orderId}',
    operationId: 'getOrder',
    summary: 'One order of the seller, with the shipping address',
    response: orderDetailsSchema,
    errors: EBAY_READ,
  },
  {
    method: 'post',
    path: '/accounts/{id}/orders/{orderId}/shipping',
    operationId: 'shipOrder',
    summary: 'Ships the whole order with a tracking number; never replayed',
    idempotent: 'optional',
    body: shipOrderSchema,
    response: orderSchema,
    errors: [...EBAY_WRITE, 'ORDER_NOT_SHIPPABLE'],
  },
  {
    method: 'post',
    path: '/accounts/{id}/messages',
    operationId: 'sendMessage',
    summary: 'Sends a message to the buyer of an order; never replayed',
    idempotent: 'required',
    body: sendMessageSchema,
    response: messageSentSchema,
    errors: [
      ...EBAY_READ,
      'EBAY_SCOPE_MISSING',
      'EBAY_REQUEST_REJECTED',
      'MESSAGE_CONTENT_REJECTED',
      'MESSAGE_DELIVERY_UNKNOWN',
    ],
  },
  {
    method: 'get',
    path: '/accounts/{id}/conversations',
    operationId: 'listConversations',
    summary:
      'One page of conversations with buyers, with their last message; needs the messages:read scope',
    query: listConversationsQuerySchema,
    response: pageSchema(conversationSchema),
    errors: ['VALIDATION_ERROR', 'EBAY_SCOPE_MISSING', ...EBAY_READ],
  },
  {
    method: 'get',
    path: '/accounts/{id}/conversations/{conversationId}',
    operationId: 'getConversation',
    summary:
      'Every message of one conversation, oldest first (500 at most); needs the messages:read scope',
    response: conversationDetailsSchema,
    errors: ['EBAY_SCOPE_MISSING', 'CONVERSATION_TOO_LARGE', ...EBAY_READ],
  },
  {
    method: 'get',
    path: '/accounts/{id}/feedback',
    operationId: 'listFeedback',
    summary: 'One page of the feedback received by the seller, newest first',
    query: listFeedbackQuerySchema,
    response: pageSchema(feedbackSchema),
    errors: ['VALIDATION_ERROR', 'FEEDBACK_SEARCH_TOO_LARGE', ...TRADING_READ],
  },
];

type JsonSchema = Record<string, unknown>;

/** JSON Schema of `schema`; dates are sent as ISO 8601 strings. */
const toSchema = (schema: z.ZodType, io: 'input' | 'output'): JsonSchema => {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
    io,
    unrepresentable: 'any',
    override: ({ zodSchema, jsonSchema }) => {
      if (zodSchema._zod.def.type === 'date') {
        jsonSchema.type = 'string';
        jsonSchema.format = 'date-time';
      }
      // z.int() adds the safe-integer range: noise for a client, not a rule of the API.
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
    },
  });
  return json;
};

const isPublic = ({ method, path }: RouteSpec): boolean =>
  PUBLIC_ROUTES.some((route) => route.method.toLowerCase() === method && route.path === path);

const commonErrors = (route: RouteSpec): ErrorCode[] => [
  'INTERNAL_ERROR',
  ...(isPublic(route) ? [] : (['UNAUTHORIZED'] as const)),
  // The read-only key opens GET (and HEAD) only.
  ...(isPublic(route) || route.method === 'get' ? [] : (['API_KEY_READ_ONLY'] as const)),
  // A scoped key opens only the routes of its scopes, reads included.
  ...(isPublic(route) ? [] : (['API_KEY_SCOPE_MISSING'] as const)),
  // /health is mounted before the rate limiters.
  ...(route.path === '/health' ? [] : (['RATE_LIMITED'] as const)),
  ...(route.body ? BODY_ERRORS : []),
  ...(route.path.includes('{id}') ? (['NOT_FOUND'] as const) : []),
  ...(route.idempotent ? (['IDEMPOTENCY_KEY_REUSED', 'IDEMPOTENCY_IN_PROGRESS'] as const) : []),
];

const ALL_CODES = Object.keys(HTTP_STATUS_BY_CODE) as ErrorCode[];

/** Error responses by status, codes in the order of HTTP_STATUS_BY_CODE. */
const errorResponses = (route: RouteSpec): Record<string, unknown> => {
  const listed = new Set([...route.errors, ...commonErrors(route)]);
  const byStatus = new Map<number, ErrorCode[]>();
  for (const code of ALL_CODES.filter((code) => listed.has(code))) {
    const status = HTTP_STATUS_BY_CODE[code];
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  return Object.fromEntries(
    [...byStatus.entries()]
      .sort(([a], [b]) => a - b)
      .map(([status, codes]) => [
        String(status),
        {
          description: `Error: ${codes.join(', ')}`,
          'x-error-codes': codes,
          content:
            route.response === 'html'
              ? { 'text/html': { schema: { type: 'string' } } }
              : { 'application/json': { schema: errorSchema(codes) } },
        },
      ]),
  );
};

const errorSchema = (codes: ErrorCode[]): JsonSchema =>
  toSchema(
    z.object({
      error: z.object({
        code: z.enum(codes as [ErrorCode, ...ErrorCode[]]),
        message: z.string(),
        details: z.unknown().optional().describe('Depends on the code, e.g. validation issues'),
      }),
    }),
    'output',
  );

const parametersOf = (route: RouteSpec): JsonSchema[] => [
  ...[...route.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    description: PATH_PARAMS[name].description,
    schema: toSchema(PATH_PARAMS[name].schema, 'input'),
  })),
  ...Object.entries(route.query?.shape ?? {}).map(([name, schema]) => ({
    name,
    in: 'query',
    required: !schema.safeParse(undefined).success,
    // Output side: the query string is coerced before the rules apply (page "2" → 2).
    schema: toSchema(schema, 'output'),
  })),
  ...(route.idempotent
    ? [
        {
          name: 'Idempotency-Key',
          in: 'header',
          required: route.idempotent === 'required',
          description: idempotencyKeySchema.description,
          schema: toSchema(idempotencyKeySchema, 'input'),
        },
      ]
    : []),
];

const operationOf = (route: RouteSpec): JsonSchema => {
  const parameters = parametersOf(route);
  return {
    operationId: route.operationId,
    summary: route.summary,
    ...(isPublic(route) ? { security: [] } : {}),
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(route.body
      ? {
          requestBody: {
            // express.json() leaves {} without a body: optional when {} is a valid body.
            required: !route.body.safeParse({}).success,
            content: { 'application/json': { schema: toSchema(route.body, 'input') } },
          },
        }
      : {}),
    responses: {
      '200': {
        description: 'Success',
        content:
          route.response === 'html'
            ? { 'text/html': { schema: { type: 'string' } } }
            : { 'application/json': { schema: toSchema(route.response, 'output') } },
      },
      ...(route.redirect
        ? {
            '303': {
              description: route.redirect,
              headers: {
                Location: { description: 'Return URL', schema: { type: 'string' } },
              },
            },
          }
        : {}),
      ...errorResponses(route),
    },
  };
};

/** The OpenAPI 3.1 contract of the REST API, written to src/http/openapi.json by `npm run openapi`. */
export function buildOpenApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, JsonSchema>> = {};
  for (const route of ROUTES) {
    paths[route.path] = { ...paths[route.path], [route.method]: operationOf(route) };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'ebay-core',
      version: API_VERSION,
      description:
        'Gateway for eBay seller accounts. Errors: { "error": { "code", "message", "details"? } }.',
    },
    security: [{ bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths,
  };
}
