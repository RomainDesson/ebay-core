import type { AccountService } from '../../services/accountService';
import type { EbayService } from '../../services/ebayService';

/** Subset of EbayService used by the HTTP layer (easy to mock in tests). */
export type EbayServicePort = Pick<
  EbayService,
  'config' | 'baseUrl' | 'accessToken' | 'tokenExpiration' | 'getActiveListings'
>;

/** Account use cases exposed over HTTP. */
export type AccountServicePort = Pick<
  AccountService,
  'createAccount' | 'defaultAccountAuthorizationUrl' | 'completeAuthorization'
>;
