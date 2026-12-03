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
  /** Creates or replaces the tokens of an existing account. */
  save(accountId: string, tokens: AccountTokens): Promise<void>;
  /** Returns the tokens of the account, or null if it has none. */
  get(accountId: string): Promise<AccountTokens | null>;
}
