// The only layer talking to eBay (ebay-api, axios). Raw eBay types never leave it.
export type { EbayApiClient, EbayHttpRequest } from './ebayApi';
export { createEbayClientFactory, type EbayClientFactory } from './ebayClient';
export { redactEbayError } from './ebayErrors';
export {
  createEbayGateway,
  type EbayGateway,
  type Listing,
  type SellerIdentity,
} from './ebayGateway';
export { createEbayOAuthClient, type EbayOAuthClient } from './ebayOAuth';
export { EBAY_SCOPES } from './scopes';
