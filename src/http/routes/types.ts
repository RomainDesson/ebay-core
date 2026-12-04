import type { AccountService } from '../../services/accountService';
import type { EbayService } from '../../services/ebayService';

/** Legacy single-account routes used by the HTTP layer (easy to mock in tests). */
export type EbayServicePort = Pick<EbayService, 'config' | 'getStatus' | 'getActiveListings'>;

/** Account use cases exposed over HTTP. */
export type AccountServicePort = Pick<
  AccountService,
  | 'createAccount'
  | 'defaultAccountAuthorizationUrl'
  | 'completeAuthorization'
  | 'getSellerIdentity'
  | 'listAccounts'
  | 'getAccount'
  | 'renameAccount'
  | 'reauthorizeAccount'
  | 'deleteAccount'
>;
