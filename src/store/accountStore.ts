export type AccountStatus = 'PENDING' | 'CONNECTED' | 'NEEDS_REAUTH';

/** Fixed id of the account the legacy single-account OAuth flow attaches its tokens to. */
export const DEFAULT_ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
export const DEFAULT_ACCOUNT_LABEL = 'default';

/**
 * Persistence of the seller accounts and their status. Tokens live in the TokenStore.
 *
 * To come with p2-02: `connect(accountId, tokens, identity)` saving the tokens, the eBay user id
 * and the CONNECTED status in ONE transaction, so that a failed identity lookup never leaves a
 * CONNECTED account without `ebayUserId`.
 */
export interface AccountStore {
  /** Creates the default account if missing (never overwrites it) and returns its id. */
  ensureDefaultAccount(options: { marketplaceId: string; scopes: string[] }): Promise<string>;
  setStatus(accountId: string, status: AccountStatus): Promise<void>;
}
