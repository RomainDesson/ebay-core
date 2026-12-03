import axios from 'axios';
import type { EbayConfig } from '../../config/env';
import { AppError, fromEbayError } from '../../errors';
import type { TokenStore } from '../../store/tokenStore';

interface EbayTokenResponse {
  access_token: string;
  /** Absent from most refresh_token grant responses: the previous one stays valid. */
  refresh_token?: string;
  expires_in: number;
  refresh_token_expires_in?: number;
}

/** OAuth scopes requested for every seller account. */
export const EBAY_SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
];

export interface InitialTokens {
  accessToken: string | null;
  refreshToken: string | null;
  expiresIn: number;
}

/** Access tokens are considered expired 5 minutes before eBay's deadline. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const authRequired = (cause?: unknown) =>
  new AppError('EBAY_AUTH_REQUIRED', 401, 'eBay authentication required', { cause });

export class EbayService {
  readonly config: EbayConfig;
  readonly baseUrl: string;
  private readonly tokenStore: TokenStore;
  private readonly accountId: string;

  accessToken: string | null = null;
  refreshToken: string | null = null;
  tokenExpiration: number | null = null;
  private refreshTokenExpiresAt: Date | null = null;

  constructor(config: EbayConfig, tokenStore: TokenStore, accountId: string) {
    this.config = config;
    this.tokenStore = tokenStore;
    this.accountId = accountId;
    this.baseUrl = this.config.sandbox ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';

    // Not awaited on purpose for now (behavior kept as is, fixed in ticket 04).
    void this.loadTokens();
  }

  // Token management
  async loadTokens(): Promise<void> {
    const savedTokens = await this.tokenStore.get(this.accountId);
    if (savedTokens) {
      this.accessToken = savedTokens.accessToken;
      this.refreshToken = savedTokens.refreshToken;
      this.tokenExpiration = savedTokens.accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS;
      this.refreshTokenExpiresAt = savedTokens.refreshTokenExpiresAt;
    }
  }

  private basicAuthHeader(): string {
    const credentials = Buffer.from(`${this.config.appId}:${this.config.certId}`).toString(
      'base64',
    );
    return `Basic ${credentials}`;
  }

  /** Keeps the eBay response in memory and saves it; a missing refresh token keeps the previous one. */
  private async storeTokens(data: EbayTokenResponse): Promise<void> {
    const now = Date.now();
    const accessTokenExpiresAt = new Date(now + data.expires_in * 1000);

    if (data.refresh_token) {
      this.refreshToken = data.refresh_token;
      this.refreshTokenExpiresAt = data.refresh_token_expires_in
        ? new Date(now + data.refresh_token_expires_in * 1000)
        : null;
    }
    this.accessToken = data.access_token;
    this.tokenExpiration = accessTokenExpiresAt.getTime() - EXPIRY_MARGIN_MS;

    await this.tokenStore.save(this.accountId, {
      accessToken: this.accessToken,
      accessTokenExpiresAt,
      refreshToken: this.refreshToken as string,
      refreshTokenExpiresAt: this.refreshTokenExpiresAt,
    });
  }

  async refreshAccessToken(): Promise<void> {
    let data: EbayTokenResponse;
    try {
      const response = await axios.post<EbayTokenResponse>(
        `${this.baseUrl}/identity/v1/oauth2/token`,
        `grant_type=refresh_token&refresh_token=${this.refreshToken}&scope=${this.getRequiredScopes()}`,
        {
          headers: {
            Authorization: this.basicAuthHeader(),
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
      );
      data = response.data;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      // eBay rejected the refresh token itself: the account must be re-authorized.
      if (status === 400 || status === 401) throw authRequired(error);
      throw fromEbayError(error);
    }

    await this.storeTokens(data);
  }

  getRequiredScopes(): string {
    return EBAY_SCOPES.join(' ');
  }

  async ensureValidToken(): Promise<string> {
    if (!this.accessToken || !this.refreshToken) {
      throw authRequired();
    }

    if (this.tokenExpiration && Date.now() >= this.tokenExpiration) {
      await this.refreshAccessToken();
    }

    return this.accessToken as string;
  }

  // Listings retrieval
  async getActiveListings(): Promise<unknown> {
    const token = await this.ensureValidToken();

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-EBAY-C-MARKETPLACE-ID': this.config.marketplaceId,
    };

    console.log('eBay listings request:', {
      url: `${this.baseUrl}/sell/marketplace/v1/item`,
      marketplaceId: this.config.marketplaceId,
      isSandbox: this.config.sandbox,
      headers: { ...headers, Authorization: 'Bearer [HIDDEN]' },
    });

    try {
      const response = await axios.get<{ total?: number; items?: unknown[] }>(
        `${this.baseUrl}/sell/marketplace/v1/item`,
        {
          headers,
          params: {
            limit: 100,
            offset: 0,
            filter: 'status:{ACTIVE}', // only fetch active listings
          },
        },
      );

      console.log('eBay listings response:', {
        total: response.data?.total,
        count: response.data?.items?.length,
        data: response.data,
      });

      return response.data;
    } catch (error) {
      throw fromEbayError(error);
    }
  }

  async getInitialTokens(authorizationCode: string): Promise<InitialTokens> {
    let data: EbayTokenResponse;
    try {
      const response = await axios.post<EbayTokenResponse>(
        `${this.baseUrl}/identity/v1/oauth2/token`,
        `grant_type=authorization_code&code=${authorizationCode}&redirect_uri=${this.config.ruName}`,
        {
          headers: {
            Authorization: this.basicAuthHeader(),
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
      );
      data = response.data;
    } catch (error) {
      throw fromEbayError(error);
    }

    await this.storeTokens(data);

    return {
      accessToken: this.accessToken,
      refreshToken: this.refreshToken,
      expiresIn: data.expires_in,
    };
  }
}
