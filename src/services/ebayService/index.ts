import axios, { type AxiosError } from 'axios';
import type { EbayConfig } from '../../config/env';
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

/** Safety margin: the access token is considered expired 5 minutes early. */
const EXPIRATION_MARGIN_MS = 300000;

export interface InitialTokens {
  accessToken: string | null;
  refreshToken: string | null;
  expiresIn: number;
}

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
      this.tokenExpiration = savedTokens.accessTokenExpiresAt.getTime() - EXPIRATION_MARGIN_MS;
      this.refreshTokenExpiresAt = savedTokens.refreshTokenExpiresAt;
    }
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
    this.tokenExpiration = accessTokenExpiresAt.getTime() - EXPIRATION_MARGIN_MS;

    await this.tokenStore.save(this.accountId, {
      accessToken: this.accessToken,
      accessTokenExpiresAt,
      refreshToken: this.refreshToken as string,
      refreshTokenExpiresAt: this.refreshTokenExpiresAt,
    });
  }

  async refreshAccessToken(): Promise<void> {
    try {
      const credentials = Buffer.from(`${this.config.appId}:${this.config.certId}`).toString(
        'base64',
      );

      const response = await axios.post<EbayTokenResponse>(
        `${this.baseUrl}/identity/v1/oauth2/token`,
        `grant_type=refresh_token&refresh_token=${this.refreshToken}&scope=${this.getRequiredScopes()}`,
        {
          headers: {
            Authorization: `Basic ${credentials}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
      );

      await this.storeTokens(response.data);
    } catch (error) {
      console.error('Erreur refresh token:', (error as AxiosError).response?.data);
      throw new Error('Impossible de rafraîchir le token');
    }
  }

  getRequiredScopes(): string {
    return EBAY_SCOPES.join(' ');
  }

  async ensureValidToken(): Promise<string> {
    if (!this.accessToken || !this.refreshToken) {
      throw new Error('Tokens non initialisés. Authentification requise.');
    }

    if (this.tokenExpiration && Date.now() >= this.tokenExpiration) {
      await this.refreshAccessToken();
    }

    return this.accessToken as string;
  }

  // Listings retrieval
  async getActiveListings(): Promise<unknown> {
    try {
      console.log('Début getActiveListings...');
      const token = await this.ensureValidToken();

      if (!this.config.marketplaceId) {
        throw new Error('MarketplaceId non défini');
      }

      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-EBAY-C-MARKETPLACE-ID': this.config.marketplaceId,
      };

      console.log('Configuration API eBay:', {
        url: `${this.baseUrl}/sell/marketplace/v1/item`,
        marketplaceId: this.config.marketplaceId,
        isSandbox: this.config.sandbox,
        headers: {
          ...headers,
          Authorization: 'Bearer [HIDDEN]',
        },
      });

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

      console.log('Réponse API eBay:', {
        total: response.data?.total,
        count: response.data?.items?.length,
        data: response.data,
      });

      return response.data;
    } catch (err) {
      const error = err as AxiosError;
      console.error('Erreur Listings détaillée:', {
        status: error.response?.status,
        statusText: error.response?.statusText,
        data: error.response?.data,
        url: error.config?.url,
        headers: {
          ...error.config?.headers,
          Authorization: 'Bearer [HIDDEN]',
        },
        marketplaceId: this.config.marketplaceId,
        isSandbox: this.config.sandbox,
      });
      throw new Error(`Erreur lors de la récupération des annonces: ${error.message}`);
    }
  }

  async getInitialTokens(authorizationCode: string): Promise<InitialTokens> {
    try {
      const credentials = Buffer.from(`${this.config.appId}:${this.config.certId}`).toString(
        'base64',
      );

      const response = await axios.post<EbayTokenResponse>(
        `${this.baseUrl}/identity/v1/oauth2/token`,
        `grant_type=authorization_code&code=${authorizationCode}&redirect_uri=${this.config.ruName}`,
        {
          headers: {
            Authorization: `Basic ${credentials}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        },
      );

      await this.storeTokens(response.data);

      return {
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        expiresIn: response.data.expires_in,
      };
    } catch (error) {
      console.error('Erreur obtention tokens:', (error as AxiosError).response?.data);
      throw new Error("Impossible d'obtenir les tokens initiaux");
    }
  }
}
