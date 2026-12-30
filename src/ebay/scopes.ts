/** Orders (Sell Fulfillment), read and write (tracking numbers). */
export const FULFILLMENT_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment';

/** Listings read through the Trading API (GetMyeBaySelling, GetItem). */
export const INVENTORY_READ_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly';

/** Listings changed through the Trading API (ReviseInventoryStatus, EndFixedPriceItem). */
export const INVENTORY_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.inventory';

/** Listings written through the replacements of the Trading API. */
export const LISTING_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.listing';

/** Seller business policies, read only (Account API). */
export const ACCOUNT_READ_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.account.readonly';

/** Messages between the seller and buyers (Message API). */
export const MESSAGE_SCOPE = 'https://api.ebay.com/oauth/api_scope/commerce.message';

/**
 * The single list of OAuth scopes requested when connecting a seller account: listings
 * (sell.inventory), orders (sell.fulfillment) and the seller identity (commerce.identity, read by
 * the callback and GET /accounts/:id/me), then the scopes of the upcoming domains, granted in one
 * reconnection (#148; the listing validation requires the last two). A refresh asks for the scopes stored on the
 * account: adding a scope here means reconnecting each account (POST /accounts/:id/reauth), and
 * the scope must be offered by both application keysets, or eBay rejects the authorization URL.
 */
export const EBAY_SCOPES: readonly string[] = Object.freeze([
  'https://api.ebay.com/oauth/api_scope',
  INVENTORY_SCOPE,
  INVENTORY_READ_SCOPE,
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
  FULFILLMENT_SCOPE,
  // Traffic report, seller standards, customer service metrics.
  'https://api.ebay.com/oauth/api_scope/sell.analytics.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.finances',
  MESSAGE_SCOPE,
  // Returns, item-not-received inquiries, cancellations: the write scope also opens the reads.
  'https://api.ebay.com/oauth/api_scope/sell.return',
  'https://api.ebay.com/oauth/api_scope/sell.inquiry',
  'https://api.ebay.com/oauth/api_scope/sell.cancellation',
  'https://api.ebay.com/oauth/api_scope/sell.payment.dispute',
  'https://api.ebay.com/oauth/api_scope/commerce.notification.subscription',
  'https://api.ebay.com/oauth/api_scope/commerce.feedback',
  // Replacements of the Trading listing writes (sell.listing), seller business policies (read only).
  LISTING_SCOPE,
  ACCOUNT_READ_SCOPE,
]);
