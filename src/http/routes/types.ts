import type { AccountService } from '../../services/accountService';
import type { FeedbackService } from '../../services/feedbackService';
import type { ListingService } from '../../services/listingService';
import type { OrderService } from '../../services/orderService';

/** Account use cases exposed over HTTP. */
export type AccountServicePort = Pick<
  AccountService,
  | 'createAccount'
  | 'completeAuthorization'
  | 'callbackReturn'
  | 'getSellerIdentity'
  | 'listAccounts'
  | 'getAccount'
  | 'renameAccount'
  | 'reauthorizeAccount'
  | 'deleteAccount'
>;

/** Listing use cases exposed over HTTP. */
export type ListingServicePort = Pick<
  ListingService,
  | 'listListings'
  | 'getListing'
  | 'updateListing'
  | 'updateVariation'
  | 'endListing'
  | 'validateListing'
>;

/** Order use cases exposed over HTTP. */
export type OrderServicePort = Pick<
  OrderService,
  'listOrders' | 'getOrder' | 'shipOrder' | 'sendMessage' | 'listConversations' | 'getConversation'
>;

/** Feedback use cases exposed over HTTP. */
export type FeedbackServicePort = Pick<FeedbackService, 'listFeedback'>;
