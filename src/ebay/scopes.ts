/** Orders (Sell Fulfillment), read and write (tracking numbers). */
export const FULFILLMENT_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment';

/** Listings read through the Trading API (GetMyeBaySelling, GetItem). */
export const INVENTORY_READ_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly';

/** Listings changed through the Trading API (ReviseInventoryStatus, EndFixedPriceItem). */
export const INVENTORY_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.inventory';

/**
 * The single list of OAuth scopes requested when connecting a seller account: listings
 * (sell.inventory), orders (sell.fulfillment) and the seller identity (commerce.identity, read by
 * the callback and GET /accounts/:id/me). A refresh asks for the scopes stored on the account:
 * adding a scope here means reconnecting each account (POST /accounts/:id/reauth).
 */
export const EBAY_SCOPES: readonly string[] = Object.freeze([
  'https://api.ebay.com/oauth/api_scope',
  INVENTORY_SCOPE,
  INVENTORY_READ_SCOPE,
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
  FULFILLMENT_SCOPE,
]);
