/** Orders (Sell Fulfillment), read and write: tracking numbers come in phase 5. */
export const FULFILLMENT_SCOPE = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment';

/**
 * The single list of OAuth scopes requested when connecting a seller account: listings
 * (sell.inventory), orders (sell.fulfillment) and the seller identity (commerce.identity, read by
 * the callback and GET /accounts/:id/me). A refresh asks for the scopes stored on the account:
 * adding a scope here means reconnecting each account (POST /accounts/:id/reauth).
 */
export const EBAY_SCOPES: string[] = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
  FULFILLMENT_SCOPE,
];
