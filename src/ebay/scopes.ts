/**
 * The single list of OAuth scopes requested when connecting a seller account: listings
 * (sell.inventory) and the seller identity (commerce.identity, read by the callback and
 * GET /accounts/:id/me). A refresh asks for the scopes stored on the account.
 */
export const EBAY_SCOPES: string[] = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
];
