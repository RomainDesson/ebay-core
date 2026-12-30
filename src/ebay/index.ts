// The only layer talking to eBay (ebay-api, axios). Raw eBay types never leave it.
export type { EbayHttpRequest } from './ebayApi';
export { createEbayClientFactory, type EbayClientFactory } from './ebayClient';
export { redactEbayError } from './ebayErrors';
export {
  type Conversation,
  type ConversationDetails,
  type ConversationQuery,
  createEbayGateway,
  type EbayGateway,
  type Feedback,
  type FeedbackQuery,
  type Listing,
  type ListingContent,
  type ListingContentOptions,
  type ListingDetails,
  type ListingValidation,
  type ListingVariation,
  type Order,
  type OrderDetails,
  type OrderListDetails,
  type OrderQuery,
  type SellerIdentity,
  type Shipment,
} from './ebayGateway';
export { createEbayOAuthClient, type EbayOAuthClient } from './ebayOAuth';
