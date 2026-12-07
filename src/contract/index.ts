// Response formats of the gateway: single source of the TypeScript types and of the OpenAPI
// contract. Packages only (zod): src/ebay, src/services and src/http import it.
import { z } from 'zod';

/** One page of a list, shared by every paginated response. */
export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    page: z.int().min(1),
    pageSize: z.int().min(1).max(100),
    total: z.int().min(0).describe('Number of items over all pages'),
  });

export type Page<T> = { items: T[]; page: number; pageSize: number; total: number };

const accountStatusSchema = z
  .enum(['PENDING', 'CONNECTED', 'NEEDS_REAUTH'])
  .describe('NEEDS_REAUTH: the seller must reconnect the account through a new authorization URL');

/** An account as exposed to clients: never its tokens nor its scopes. */
export const accountSummarySchema = z.object({
  id: z.uuid(),
  label: z.string(),
  ebayUserId: z.string().nullable().describe('eBay user id of the seller, known once connected'),
  status: accountStatusSchema,
  marketplaceId: z.string(),
  createdAt: z.date(),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;

/** Summary plus the refresh token expiry, to know when the seller must reconnect. */
export const accountDetailsSchema = accountSummarySchema.extend({
  refreshTokenExpiresAt: z.date().nullable().describe('null: no tokens yet, or unknown expiry'),
});

export type AccountDetailsView = z.infer<typeof accountDetailsSchema>;

/** Identity of the seller behind an account, read from eBay. */
export const sellerIdentitySchema = z.object({
  accountId: z.uuid(),
  ebayUserId: z.string(),
  username: z.string(),
  accountType: z.string().nullable().describe('INDIVIDUAL or BUSINESS, as eBay reports it'),
  registrationMarketplaceId: z.string().nullable(),
});

export type SellerIdentity = z.infer<typeof sellerIdentitySchema>;

/** Decimal string with two decimals ("12.50"), never a float. */
const amountSchema = z.object({
  amount: z.string().regex(/^\d+\.\d{2}$/),
  currency: z.string(),
});

export type Amount = z.infer<typeof amountSchema>;

/** A listing of the seller. */
export const listingSchema = z.object({
  id: z.string(),
  title: z.string(),
  price: amountSchema.describe('Lowest variation price for a multi-variation listing'),
  quantityAvailable: z
    .int()
    .min(0)
    .describe('Quantity still available for sale: listed quantity minus quantity sold'),
  quantitySold: z.int(),
  url: z.string().describe("Listing page on the account's marketplace"),
  imageUrl: z.string().nullable().describe('Gallery photo; null when the listing has none'),
  status: z.enum(['ACTIVE', 'ENDED']),
  hasVariations: z
    .boolean()
    .describe('Multi-variation listing: lowest variation price, quantities summed'),
});

export type Listing = z.infer<typeof listingSchema>;

/** One variation of a multi-variation listing (detail only). */
const listingVariationSchema = z.object({
  sku: z.string().nullable().describe('null when the variation has no SKU: it cannot be changed'),
  attributes: z
    .record(z.string(), z.string())
    .describe('Variation specifics, e.g. { "Size": "M" }'),
  price: amountSchema,
  quantityAvailable: z.int().min(0),
  quantitySold: z.int(),
});

export type ListingVariation = z.infer<typeof listingVariationSchema>;

/** A listing with its variations (empty for a single-variation listing). */
export const listingDetailsSchema = listingSchema.extend({
  variations: z.array(listingVariationSchema),
});

export type ListingDetails = z.infer<typeof listingDetailsSchema>;

/** An order in the list: buyer username only, no name nor address. */
export const orderSchema = z.object({
  id: z.string(),
  createdAt: z.string().describe('ISO 8601, UTC'),
  status: z.enum(['TO_SHIP', 'PARTIALLY_SHIPPED', 'SHIPPED', 'CANCELLED']),
  buyer: z.object({ username: z.string() }),
  total: amountSchema.describe('Total paid by the buyer'),
  items: z.array(
    z.object({
      listingId: z.string(),
      title: z.string(),
      sku: z.string().nullable(),
      quantity: z.int(),
      lineTotal: amountSchema.describe('Price of the line, quantity included'),
    }),
  ),
});

export type Order = z.infer<typeof orderSchema>;

/** Shipping address of an order; any field eBay leaves out is null. Never phone nor email. */
const shipToSchema = z.object({
  fullName: z.string().nullable(),
  addressLine1: z.string().nullable(),
  addressLine2: z.string().nullable(),
  city: z.string().nullable(),
  postalCode: z.string().nullable(),
  stateOrProvince: z.string().nullable(),
  countryCode: z.string().nullable(),
});

export type ShipTo = z.infer<typeof shipToSchema>;

/** One order with its shipping address: only the detail exposes the buyer's name and address. */
export const orderDetailsSchema = orderSchema.extend({
  shipTo: shipToSchema.nullable().describe('null when eBay sends no shipping address'),
});

export type OrderDetails = z.infer<typeof orderDetailsSchema>;
