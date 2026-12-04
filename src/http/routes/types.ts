import type { AccountService } from '../../services/accountService';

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
