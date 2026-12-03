import type { EbayConfig } from '../../config/env';
import type { EbayGateway } from '../../ebay';
import { type TokenStore, UnreadableTokenError } from '../../store/tokenStore';

export interface EbayServiceDependencies {
  ebay: Pick<EbayGateway, 'getActiveListings'>;
  tokenStore: Pick<TokenStore, 'get'>;
  /** Account of the legacy single-account routes (the default account). */
  accountId: string;
}

/** Token state of the default account, without the token itself. */
export interface LegacyTokenStatus {
  hasToken: boolean;
  /** Access token expiry (ms since epoch), null without token. */
  tokenExpiration: number | null;
}

/**
 * Legacy single-account routes (/status, /api/listings) on the default account, removed in
 * p2-05. Holds no token: every call goes through the eBay layer or reads the TokenStore.
 */
export class EbayService {
  constructor(
    readonly config: EbayConfig,
    private readonly deps: EbayServiceDependencies,
  ) {}

  getActiveListings(): Promise<unknown> {
    return this.deps.ebay.getActiveListings(this.deps.accountId);
  }

  async getStatus(): Promise<LegacyTokenStatus> {
    let tokens: Awaited<ReturnType<TokenStore['get']>>;
    try {
      tokens = await this.deps.tokenStore.get(this.deps.accountId);
    } catch (error) {
      if (!(error instanceof UnreadableTokenError)) throw error;
      tokens = null;
    }
    return {
      hasToken: tokens !== null,
      tokenExpiration: tokens ? tokens.accessTokenExpiresAt.getTime() : null,
    };
  }
}
