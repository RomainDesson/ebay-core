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

export type Page<T> = z.infer<ReturnType<typeof pageSchema<z.ZodType<T>>>>;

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
  reconnectRequired: z
    .boolean()
    .describe(
      'true: CONNECTED but missing a scope the gateway now requests; reconnect with POST /accounts/{id}/reauth',
    ),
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
const listingSchema = z.object({
  id: z.string(),
  title: z.string(),
  sku: z
    .string()
    .nullable()
    .describe("The listing's own SKU; null without one (variation SKUs are in variations)"),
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

/** One variation of a multi-variation listing (list and detail). */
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

/** A listing with its variations (empty for a single-variation listing): list and detail. */
export const listingDetailsSchema = listingSchema.extend({
  variations: z.array(listingVariationSchema),
});

export type ListingDetails = z.infer<typeof listingDetailsSchema>;

/** One item specific of a listing, e.g. { "name": "Brand", "values": ["Acme"] }. */
const listingSpecificSchema = z.object({
  name: z.string(),
  values: z.array(z.string()),
});

/** One vehicle (or device) the part fits, as listed by the seller. */
const listingCompatibilitySchema = z.object({
  attributes: z
    .record(z.string(), z.string())
    .describe('e.g. { "Make": "BMW", "Year": "2010" }; several values joined by ", "'),
  notes: z.string().nullable(),
});

const namedSchema = z.object({ id: z.string(), name: z.string() });

/** Everything else that describes a listing, on demand; null when eBay sends nothing. */
const listingFullDetailsSchema = z.object({
  photos: z.array(z.string()).describe('Every photo of the listing, in eBay order'),
  category: namedSchema.describe('Primary eBay category'),
  condition: namedSchema
    .extend({ description: z.string().nullable().describe("The seller's own words") })
    .nullable(),
  vatPercent: z.string().nullable().describe('Decimal string, as eBay sends it, e.g. "20.0"'),
  policies: z
    .object({
      payment: namedSchema.nullable(),
      shipping: namedSchema.nullable(),
      returns: namedSchema.nullable(),
    })
    .describe("The seller's business policies used by the listing"),
  location: z
    .object({
      city: z.string().nullable(),
      postalCode: z.string().nullable(),
      country: z.string().describe('eBay country code, e.g. FR'),
    })
    .describe('Where the item is'),
  manufacturer: z
    .object({
      companyName: z.string().nullable(),
      street1: z.string().nullable(),
      street2: z.string().nullable(),
      city: z.string().nullable(),
      postalCode: z.string().nullable(),
      country: z.string().nullable(),
      phone: z.string().nullable(),
    })
    .nullable()
    .describe('Manufacturer declared for product safety (GPSR)'),
  dispatchDays: z.int().nullable().describe('Maximum business days before dispatch'),
  format: z.string().describe('eBay ListingType, as is, e.g. FixedPriceItem'),
  duration: z.string().describe('eBay ListingDuration, as is, e.g. GTC'),
});

export type ListingFullDetails = z.infer<typeof listingFullDetailsSchema>;

/** The listing detail: the listing with its description, specifics and, on demand, the rest. */
export const listingContentSchema = listingDetailsSchema.extend({
  description: z
    .string()
    .nullable()
    .describe(
      'HTML written by the seller, untrusted (non fiable): sanitize before display; null when none',
    ),
  specifics: z
    .array(listingSpecificSchema)
    .describe('Item specifics, in eBay order; the manufacturer part number is one of them'),
  compatibilities: z
    .array(listingCompatibilitySchema)
    .describe('Only with include=compatibilities; empty when the listing has none')
    .optional(),
  details: listingFullDetailsSchema.describe('Only with include=details').optional(),
});

export type ListingContent = z.infer<typeof listingContentSchema>;

/** A text of eBay about the listing to create. */
const validationIssueSchema = z.object({
  code: z.string().describe('eBay code, open list'),
  message: z.string().describe('Text written by eBay, untrusted: escape before display'),
  fields: z
    .array(z.string())
    .describe('Paths in the request sent to eBay, not in this body; empty when eBay gives none'),
  parameters: z.array(z.object({ name: z.string(), value: z.string() })),
});

/** eBay's verdict on a listing before its creation; nothing is published. */
export const listingValidationSchema = z.object({
  valid: z
    .boolean()
    .describe('true: eBay found no blocking error today; no guarantee for a later publication'),
  errors: z.array(validationIssueSchema).describe('Blocking errors, in eBay order'),
  warnings: z.array(validationIssueSchema),
  fees: z
    .array(
      z.object({
        type: z.string().nullable().describe('eBay fee type, e.g. INSERTION'),
        amount: amountSchema.nullable(),
        discount: amountSchema.nullable(),
      }),
    )
    .describe('Estimates; empty when the listing is refused'),
  omitted: z
    .array(
      z.enum([
        'MANUFACTURER',
        'MANUFACTURER_ADDRESS',
        'RESPONSIBLE_PERSON',
        'RESPONSIBLE_PERSON_ADDRESS',
      ]),
    )
    .describe('Product safety data of the source left out of the request because incomplete'),
});

export type ListingValidation = z.infer<typeof listingValidationSchema>;

/** An order in the list: buyer username only, no name nor address. */
export const orderSchema = z.object({
  id: z.string(),
  createdAt: z.string().describe('ISO 8601, UTC'),
  status: z.enum(['TO_SHIP', 'PARTIALLY_SHIPPED', 'SHIPPED', 'CANCELLED']),
  paymentStatus: z
    .enum(['PAID', 'PENDING', 'FAILED', 'PARTIALLY_REFUNDED', 'FULLY_REFUNDED'])
    .describe(
      'eBay orderPaymentStatus, copied as is; a refunded order keeps its shipping status, only this field says it',
    ),
  buyer: z.object({ username: z.string() }),
  total: amountSchema.describe('Total paid by the buyer'),
  items: z.array(
    z.object({
      listingId: z.string(),
      title: z.string(),
      sku: z.string().nullable(),
      quantity: z.int(),
      lineTotal: amountSchema.describe('Price of the line, quantity included, before any discount'),
    }),
  ),
});

export type Order = z.infer<typeof orderSchema>;

/** A postal address; any field eBay leaves out is null. */
const addressSchema = z.object({
  addressLine1: z.string().nullable(),
  addressLine2: z.string().nullable(),
  city: z.string().nullable(),
  postalCode: z.string().nullable(),
  stateOrProvince: z.string().nullable(),
  countryCode: z.string().nullable(),
});

export type Address = z.infer<typeof addressSchema>;

/** Shipping address of an order; any field eBay leaves out is null. Never phone nor email. */
const shipToSchema = z.object({
  fullName: z.string().nullable(),
  ...addressSchema.shape,
});

export type ShipTo = z.infer<typeof shipToSchema>;

/** Buyer of an order, with what an invoice needs. Never the phone. */
const buyerDetailsSchema = orderSchema.shape.buyer.extend({
  email: z
    .string()
    .nullable()
    .describe(
      'Relay address given by eBay, not the real one; eBay stops sending it 14 days after the order (null then)',
    ),
  fullName: z.string().nullable().describe('eBay stops sending it 90 days after the order'),
  address: addressSchema
    .nullable()
    .describe(
      "Buyer's eBay registration address, not the payment method's address nor the shipping one (shipTo); null when eBay sends none. eBay stops sending the street lines 90 days after the order",
    ),
});

/** A tax collected and remitted by eBay on a line (e.g. VAT on an import). */
const ebayCollectedTaxSchema = z.object({
  type: z.string().describe('eBay taxType, e.g. VAT'),
  amount: amountSchema,
  method: z.string().nullable().describe('eBay collectionMethod, e.g. NET'),
});

const orderDetailsItemSchema = orderSchema.shape.items.element.extend({
  discountedLineTotal: amountSchema.describe(
    'Price of the line, quantity included, after discount; equal to lineTotal when none',
  ),
  deliveryCost: amountSchema
    .nullable()
    .describe(
      "Shipping cost of the line, after any delivery discount (observed in eBay's answers, not documented by eBay); null when unknown",
    ),
  ebayCollectedTaxes: z.array(ebayCollectedTaxSchema).describe('Empty when eBay collects none'),
});

/** A refund of the whole order, as eBay reports it. */
const refundSchema = z.object({
  amount: amountSchema.describe(
    "In the order currency: eBay's converted value when the refund was paid in another currency",
  ),
  date: z.string().describe('ISO 8601, UTC'),
  status: z.enum(['PENDING', 'REFUNDED', 'FAILED']),
});

export type Refund = z.infer<typeof refundSchema>;

/** A shipping fulfillment of the order, as eBay reports it (getShippingFulfillments). */
const orderShipmentSchema = z.object({
  carrier: z.string().nullable().describe('eBay shippingCarrierCode'),
  trackingNumber: z.string().nullable().describe('null when the shipment has no tracking number'),
  shippedAt: z.string().nullable().describe('ISO 8601, UTC'),
});

/**
 * One order with its shipping address and billing data: only the detail exposes the buyer's
 * name, email and addresses.
 */
export const orderDetailsSchema = orderSchema.extend({
  buyer: buyerDetailsSchema,
  items: z.array(orderDetailsItemSchema),
  shipTo: shipToSchema.nullable().describe('null when eBay sends no shipping address'),
  deliveryCost: amountSchema
    .nullable()
    .describe('Delivery cost of the order, before any delivery discount'),
  priceDiscount: amountSchema.describe(
    'Discount on the price of the lines, as a positive amount; 0.00 when none',
  ),
  deliveryDiscount: amountSchema.describe(
    'Discount on the delivery cost of the order, as a positive amount; 0.00 when none',
  ),
  paidAt: z.string().nullable().describe('ISO 8601, UTC; null while unpaid'),
  shippedAt: z.string().nullable().describe('ISO 8601, UTC, latest shipment; null if not shipped'),
  shippingService: z.string().nullable().describe('eBay shippingServiceCode'),
  shipments: z
    .array(orderShipmentSchema)
    .describe("One entry per eBay fulfillment, in eBay's order; empty if not shipped"),
  refunds: z.array(refundSchema).describe('Refunds of the whole order; empty when none'),
  refundedTotal: amountSchema.describe(
    'Sum of the REFUNDED refunds, computed by the gateway; 0.00 in the order currency when none',
  ),
});

export type OrderDetails = z.infer<typeof orderDetailsSchema>;

/** The detail format of the list (include=details): no shipments, one call per order otherwise. */
export type OrderListDetails = Omit<OrderDetails, 'shipments'>;

const WITH_DETAILS = 'Only with include=details';

/**
 * An order of the list: the Order fields, plus those of OrderDetails with include=details only
 * (optional here, so that the list without include keeps its exact shape).
 */
export const orderListItemSchema = orderSchema
  .extend({
    buyer: buyerDetailsSchema.partial({ email: true, fullName: true, address: true }),
    items: z.array(
      orderDetailsItemSchema.partial({
        discountedLineTotal: true,
        deliveryCost: true,
        ebayCollectedTaxes: true,
      }),
    ),
    ...orderDetailsSchema
      .pick({
        shipTo: true,
        deliveryCost: true,
        priceDiscount: true,
        deliveryDiscount: true,
        paidAt: true,
        shippingService: true,
        refunds: true,
        refundedTotal: true,
      })
      .partial().shape,
    // One call per order otherwise (getShippingFulfillments): the detail gives the date.
    shippedAt: z.null().describe(`${WITH_DETAILS}; always null in the list`).optional(),
  })
  .describe(`Order; ${WITH_DETAILS}, the fields of the order detail too`);

/** A message eBay accepted: the same answer on a retry, as nothing about it is kept. */
export const messageSentSchema = z.object({ status: z.literal('SENT') });

export type MessageSent = z.infer<typeof messageSentSchema>;

const messageAuthorSchema = z.enum(['SELLER', 'BUYER']).describe('SELLER: this account');

const correspondentSchema = z.object({
  username: z
    .string()
    .describe('eBay username of the other member, who may not have bought anything'),
});

const UNTRUSTED_TEXT =
  'third-party content, untrusted (non fiable): display as plain text; "" for a message without text';

/** A conversation with another member; eBay's own messages are never listed. */
export const conversationSchema = z.object({
  id: z.string().describe('eBay conversation id'),
  buyer: correspondentSchema,
  listingId: z
    .string()
    .nullable()
    .describe('Listing the conversation is about; null when eBay gives none'),
  lastMessage: z.object({
    from: messageAuthorSchema,
    createdAt: z.string().describe('ISO 8601, UTC'),
    excerpt: z.string().describe(`First 200 characters, ${UNTRUSTED_TEXT}`),
  }),
});

export type Conversation = z.infer<typeof conversationSchema>;

/** One conversation, whole. */
export const conversationDetailsSchema = z.object({
  id: z.string().describe('eBay conversation id'),
  buyer: correspondentSchema,
  messages: z
    .array(
      z.object({
        id: z.string().describe('eBay message id'),
        from: messageAuthorSchema,
        createdAt: z.string().describe('ISO 8601, UTC'),
        text: z.string().describe(`Text as eBay gives it, ${UNTRUSTED_TEXT}`),
        attachments: z.array(
          z.object({
            type: z
              .enum(['IMAGE', 'PDF', 'DOC', 'TXT', 'OTHER'])
              .describe('OTHER: a type the gateway does not know'),
            url: z
              .string()
              .nullable()
              .describe('Only for an image hosted by eBay (https://i.ebayimg.com); null otherwise'),
          }),
        ),
      }),
    )
    .describe('Every message, oldest first'),
});

export type ConversationDetails = z.infer<typeof conversationDetailsSchema>;

/** Feedback received by the seller: whitelisted fields, never the buyer's score nor eBay's summary. */
export const feedbackSchema = z.object({
  id: z.string().describe('eBay FeedbackID'),
  type: z.enum(['positive', 'neutral', 'negative']),
  createdAt: z.string().describe('ISO 8601, UTC'),
  author: z.object({ username: z.string().describe('eBay username of the buyer') }),
  comment: z
    .string()
    .describe(
      'Text written by the buyer, third-party content, untrusted (non fiable): escape before display',
    ),
  listing: z.object({
    itemId: z.string(),
    title: z
      .string()
      .nullable()
      .describe('null for feedback older than 90 days: eBay no longer sends it'),
  }),
  lineItemId: z.string().describe('eBay TransactionID of the order line'),
  orderId: z
    .string()
    .nullable()
    .describe('eBay order id (12-34567-89012); null when eBay gives none in this format'),
});

export type Feedback = z.infer<typeof feedbackSchema>;
