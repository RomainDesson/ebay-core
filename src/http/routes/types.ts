import type { EbayService } from '../../services/ebayService';

/** Subset of EbayService used by the HTTP layer (easy to mock in tests). */
export type EbayServicePort = Pick<
  EbayService,
  | 'config'
  | 'baseUrl'
  | 'accessToken'
  | 'tokenExpiration'
  | 'getActiveListings'
  | 'getInitialTokens'
  | 'getRequiredScopes'
>;
