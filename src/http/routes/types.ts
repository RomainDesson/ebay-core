import type { AccountService } from '../../services/accountService';
import type { ListingService } from '../../services/listingService';

/** Account use cases exposed over HTTP. */
export type AccountServicePort = Pick<
  AccountService,
  | 'createAccount'
  | 'completeAuthorization'
  | 'getSellerIdentity'
  | 'listAccounts'
  | 'getAccount'
  | 'renameAccount'
  | 'reauthorizeAccount'
  | 'deleteAccount'
>;

/** Listing use cases exposed over HTTP. */
export type ListingServicePort = Pick<ListingService, 'listListings' | 'getListing'>;
