import axios, { type AxiosError } from 'axios';
import type { EbayConfig } from '../config/env';
import type { TokenStorage } from '../store/tokenStorage';

interface EbayTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export interface InitialTokens {
  accessToken: string | null;
  refreshToken: string | null;
  expiresIn: number;
}

export class EbayService {
  readonly config: EbayConfig;
  readonly baseUrl: string;
  private readonly tokenStorage: TokenStorage;

  accessToken: string | null = null;
  refreshToken: string | null = null;
  tokenExpiration: number | null = null;

  constructor(config: EbayConfig, tokenStorage: TokenStorage) {
    this.config = config;
    this.tokenStorage = tokenStorage;
    this.baseUrl = this.config.sandbox ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';

    // Not awaited on purpose for now (behavior kept as is, fixed in ticket 04).
    void this.loadTokens();
  }

  // Token management
  private get storageKey(): string {
    return this.config.appId;
  }

  async loadTokens(): Promise<void> {
    const savedTokens = await this.tokenStorage.getTokens(this.storageKey);
    if (savedTokens) {
      this.accessToken = savedTokens.accessToken;
      this.refreshToken = savedTokens.refreshToken;
      this.tokenExpiration = savedTokens.tokenExpiration;
    }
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

      this.accessToken = response.data.access_token;
      this.refreshToken = response.data.refresh_token;
      this.tokenExpiration = Date.now() + response.data.expires_in * 1000 - 300000;

      await this.tokenStorage.saveTokens(this.storageKey, {
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        tokenExpiration: this.tokenExpiration,
      });
    } catch (error) {
      console.error('Erreur refresh token:', (error as AxiosError).response?.data);
      throw new Error('Impossible de rafraîchir le token');
    }
  }

  getRequiredScopes(): string {
    return [
      'https://api.ebay.com/oauth/api_scope',
      'https://api.ebay.com/oauth/api_scope/sell.inventory',
      'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
    ].join(' ');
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

      this.accessToken = response.data.access_token;
      this.refreshToken = response.data.refresh_token;
      this.tokenExpiration = Date.now() + response.data.expires_in * 1000 - 300000;

      await this.tokenStorage.saveTokens(this.storageKey, {
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        tokenExpiration: this.tokenExpiration,
      });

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

export default EbayService;
