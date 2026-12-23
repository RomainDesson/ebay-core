/** Tokens of one eBay seller account, refresh token in clear (only in memory). */
export interface AccountTokens {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  /** null when eBay did not say when the refresh token expires. */
  refreshTokenExpiresAt: Date | null;
}

/** Persistence of the tokens of each account. The rest of the code only talks to this interface. */
export interface TokenStore {
  /**
   * Replaces the tokens only if the stored access token is still `expectedAccessToken`, in one
   * atomic write. False when nothing was written (tokens replaced meanwhile, or account deleted).
   */
  replace(accountId: string, expectedAccessToken: string, tokens: AccountTokens): Promise<boolean>;
  /** Returns the tokens of the account, or null if it has none. */
  get(accountId: string): Promise<AccountTokens | null>;
}

/**
 * Raised by `TokenStore.get` when the stored tokens of an account cannot be read (encryption key
 * changed, row altered). Only that account is affected: it must be re-authorized.
 */
export class UnreadableTokenError extends Error {
  readonly code = 'TOKEN_UNREADABLE';
  readonly accountId: string;

  /** Version of the token row that was read: the marker of the status write that follows. */
  readonly tokenUpdatedAt: Date;

  constructor(accountId: string, tokenUpdatedAt: Date) {
    super(`Stored tokens of account ${accountId} are unreadable`);
    this.name = 'UnreadableTokenError';
    this.accountId = accountId;
    this.tokenUpdatedAt = tokenUpdatedAt;
  }
}
