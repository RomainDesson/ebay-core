import { z } from 'zod';
import { accountIdSchema } from '../../validation';
import { paginationSchema } from '../pagination';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Ended listings read by default: those ended in the last 30 days. */
export const ENDED_SINCE_DEFAULT_MS = 30 * DAY_MS;

/** eBay deletes a listing about 90 days after its end: no point looking further back. */
const ENDED_SINCE_MAX_MS = 90 * DAY_MS;

/** Active (default) or ended listings, optionally searched by title (contains) or exact SKU. */
export const listListingsQuerySchema = paginationSchema
  .extend({
    status: z
      .enum(['active', 'ended'])
      .default('active')
      .describe('active (default) or ended since endedSince'),
    q: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .describe('Title contains q (case-insensitive), or exact SKU of the listing or a variation')
      .optional(),
    endedSince: z.iso
      .datetime()
      .refine((since) => Date.parse(since) <= Date.now(), 'endedSince must not be in the future')
      .refine(
        (since) => Date.parse(since) >= Date.now() - ENDED_SINCE_MAX_MS,
        'endedSince must be at most 90 days back',
      )
      .describe(
        'With status=ended only: ISO 8601 UTC date, at most 90 days back; default: 30 days back',
      )
      .optional(),
  })
  .refine((query) => query.endedSince === undefined || query.status === 'ended', {
    path: ['endedSince'],
    message: 'endedSince requires status=ended',
  });

/** The listing detail: `include` adds `compatibilities`, `details` or both, in any order. */
export const getListingQuerySchema = z.strictObject({
  include: z
    .enum(['compatibilities', 'details', 'compatibilities,details', 'details,compatibilities'])
    .describe(
      'Comma-separated, any order. compatibilities: the vehicles (or devices) the part fits; details: photos, category, condition, VAT, policies, location, manufacturer, dispatch time, format; absent: neither',
    )
    .optional(),
});

/** eBay item ids are digits only; anything else is NOT_FOUND without calling eBay. */
export const itemIdSchema = z.string().regex(/^\d+$/);

/** eBay SKUs: up to 80 characters, reserved values excluded; else NOT_FOUND without calling eBay. */
export const skuSchema = z
  .string()
  .min(1)
  .max(80)
  .refine((sku) => sku !== '.' && sku !== '..');

/** Upper bound of a price, in the listing's currency: guards against typos (e.g. a missing dot). */
export const MAX_PRICE = 1_000_000;

/** Upper bound of the quantity available: guards against typos (e.g. an extra zero). */
export const MAX_QUANTITY = 100_000;

// The three price rules above as one JSON Schema pattern (leading zeros accepted, as Number()
// reads them); contractParity.test.ts checks it gives zod's verdict.
const PRICE_PATTERN =
  '^(?:0*(?:1000000(?:\\.0{1,2})?|[1-9]\\d{0,5}(?:\\.\\d{1,2})?)|0+\\.(?:[1-9]\\d?|0[1-9]))$';

const priceSchema = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/)
  .refine((price) => Number(price) > 0, 'price must be above 0')
  .refine((price) => Number(price) <= MAX_PRICE, `price must be at most ${MAX_PRICE}`)
  .meta({ pattern: PRICE_PATTERN })
  .describe(`Decimal string, at most 2 decimals, above 0 and at most ${MAX_PRICE}`);

/**
 * A listing change, at least one field: `price`, a decimal string with at most 2 decimals in
 * ]0, MAX_PRICE]; `quantityAvailable`, an integer in [0, MAX_QUANTITY] (sales excluded, as read).
 */
export const updateListingSchema = z
  .strictObject({
    price: priceSchema.optional(),
    quantityAvailable: z
      .int()
      .min(0)
      .max(MAX_QUANTITY)
      .describe('Quantity still available for sale, sales excluded')
      .optional(),
  })
  .refine(
    (revision) => revision.price !== undefined || revision.quantityAvailable !== undefined,
    'price or quantityAvailable is required',
  )
  .meta({ minProperties: 1 })
  .describe("At least one of price and quantityAvailable, in the listing's currency");

/** Why a listing is ended early; translated to Trading's EndingReason. */
export const END_REASONS = [
  'NOT_AVAILABLE',
  'INCORRECT',
  'LOST_OR_BROKEN',
  'OTHER_LISTING_ERROR',
] as const;

/** Ending a listing: an optional reason, NOT_AVAILABLE by default. */
export const endListingSchema = z.strictObject({
  reason: z.enum(END_REASONS).default('NOT_AVAILABLE').describe('Why the listing is ended early'),
});

/** eBay's own limit for a title. */
export const MAX_TITLE_LENGTH = 80;

/** A listing to check before its creation: its source and what replaces it. Strict: no mode to choose. */
export const validateListingSchema = z.strictObject({
  source: z
    .strictObject({ accountId: accountIdSchema, itemId: itemIdSchema })
    .describe(
      'Active fixed-price listing the request is built from, and the account it belongs to',
    ),
  title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
  price: priceSchema,
  quantityAvailable: z.int().min(1).max(MAX_QUANTITY),
});
