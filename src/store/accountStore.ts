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

/** An account with the expiry of its refresh token (null: no tokens, or unknown expiry). */
export interface AccountDetails extends Account {
  refreshTokenExpiresAt: Date | null;
}

/** What `AccountStore.connect` saves, plus the scopes an already connected account is checked for. */
export interface AccountConnection {
  tokens: AccountTokens;
  ebayUserId: string;
  /** Scopes granted by eBay, stored on the account. */
  scopes: string[];
  /** Scopes the gateway asks for; never written. */
  requiredScopes: readonly string[];
}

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

/**
 * Raised by `AccountStore.connect` when a NEEDS_REAUTH account, or a CONNECTED one lacking a
 * scope, is re-authorized with another eBay seller than its own. Nothing was written.
 */
export class EbayAccountMismatchError extends Error {
  readonly code = 'EBAY_ACCOUNT_MISMATCH';
  readonly accountId: string;

  constructor(accountId: string) {
    super(`Account ${accountId} belongs to another eBay seller`);
    this.name = 'EbayAccountMismatchError';
    this.accountId = accountId;
  }
}

/**
 * Raised by `AccountStore.connect` when the eBay seller is already linked to another account
 * (unique `ebayUserId`). Nothing was written.
 */
export class EbayAccountAlreadyLinkedError extends Error {
  readonly code = 'EBAY_ACCOUNT_ALREADY_LINKED';
  readonly accountId: string;
  /** Account the seller is already linked to. */
  readonly linkedAccountId: string;

  constructor(accountId: string, linkedAccountId: string) {
    super(`The eBay seller of account ${accountId} is already linked to another account`);
    this.name = 'EbayAccountAlreadyLinkedError';
    this.accountId = accountId;
    this.linkedAccountId = linkedAccountId;
  }
}

/** Persistence of the seller accounts and their status. Tokens are read from the TokenStore. */
export interface AccountStore {
  /** Creates a PENDING account. */
  create(account: {
    label: string;
    marketplaceId: string;
    scopes: readonly string[];
  }): Promise<Account>;
  /** Returns the account, or null if it does not exist. */
  get(accountId: string): Promise<Account | null>;
  /** All accounts, oldest first. */
  list(): Promise<Account[]>;
  /** The account with its refresh token expiry, or null if it does not exist. */
  getDetails(accountId: string): Promise<AccountDetails | null>;
  /** Renames the account; null if it does not exist. */
  rename(accountId: string, label: string): Promise<Account | null>;
  /** Deletes the account and its tokens; false if it did not exist. */
  delete(accountId: string): Promise<boolean>;
  /**
   * Saves the tokens, the eBay user id, the granted scopes and the CONNECTED status in ONE atomic write: a connected
   * account always has its tokens and its `ebayUserId`. Allowed from PENDING, from NEEDS_REAUTH
   * with the same seller (or none known), or from CONNECTED lacking one of `requiredScopes` with the
   * same seller, checked in that same write. Otherwise rejects with EbayAccountMismatchError (other
   * seller) or AccountNotConnectableError (CONNECTED with every scope); with
   * EbayAccountAlreadyLinkedError if the seller is linked to another account. Null if the account
   * no longer exists (deleted during the OAuth callback).
   */
  connect(accountId: string, connection: AccountConnection): Promise<Account | null>;
  /**
   * Moves a CONNECTED account to NEEDS_REAUTH in one atomic write, only if it is still CONNECTED
   * and, when given, its stored tokens are still the `observed` ones: their access token, or the
   * date of their row when they cannot be read. False if nothing changed.
   */
  markNeedsReauth(accountId: string, observed?: string | Date): Promise<boolean>;
}
