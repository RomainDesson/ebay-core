import type { AccountTokens } from './tokenStore';

export type AccountStatus = 'PENDING' | 'CONNECTED' | 'NEEDS_REAUTH';

/** A seller account, without its tokens. */
export interface Account {
  id: string;
  label: string;
  status: AccountStatus;
  /** eBay user id of the seller, known once connected. */
  ebayUserId: string | null;
  marketplaceId: string;
  scopes: string[];
  createdAt: Date;
}

/** Fixed id of the account the legacy single-account OAuth flow attaches its tokens to. */
export const DEFAULT_ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
export const DEFAULT_ACCOUNT_LABEL = 'default';

/** Statuses from which an account may be connected (OAuth callback). */
export const CONNECTABLE_STATUSES: readonly AccountStatus[] = ['PENDING', 'NEEDS_REAUTH'];

/**
 * Raised by `AccountStore.connect` when the account is not (or no longer) in a connectable status,
 * e.g. an OAuth state replayed after a successful connection. Nothing was written.
 */
export class AccountNotConnectableError extends Error {
  readonly code = 'ACCOUNT_NOT_CONNECTABLE';
  readonly accountId: string;

  constructor(accountId: string) {
    super(`Account ${accountId} is not pending re-authorization nor connection`);
    this.name = 'AccountNotConnectableError';
    this.accountId = accountId;
  }
}

/** Persistence of the seller accounts and their status. Tokens are read from the TokenStore. */
export interface AccountStore {
  /** Creates a PENDING account. */
  create(account: { label: string; marketplaceId: string; scopes: string[] }): Promise<Account>;
  /** Returns the account, or null if it does not exist. */
  get(accountId: string): Promise<Account | null>;
  /**
   * Saves the tokens, the eBay user id and the CONNECTED status in ONE atomic write: a connected
   * account always has its tokens and its `ebayUserId`. Only from a CONNECTABLE_STATUSES status,
   * checked in that same write; otherwise rejects with AccountNotConnectableError.
   */
  connect(
    accountId: string,
    connection: { tokens: AccountTokens; ebayUserId: string },
  ): Promise<Account>;
  /** Creates the default account if missing (never overwrites it) and returns its id. */
  ensureDefaultAccount(options: { marketplaceId: string; scopes: string[] }): Promise<string>;
  setStatus(accountId: string, status: AccountStatus): Promise<void>;
}
