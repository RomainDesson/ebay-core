import axios from 'axios';
import type { EbayConfig } from '../../config/env';
import { AppError } from '../../errors';
import type { TokenStorage } from '../../store/tokenStorage';
import { fromEbayError } from './ebayErrors';

export { fromEbayError, redactAxiosError } from './ebayErrors';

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

/** Access tokens are considered expired 5 minutes before eBay's deadline. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1000;

const authRequired = (cause?: unknown) =>
  new AppError('EBAY_AUTH_REQUIRED', 'eBay authentication required', { cause });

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
  }

  /** Creates a service whose saved tokens are loaded before it is used. */
  static async create(config: EbayConfig, tokenStorage: TokenStorage): Promise<EbayService> {
    const service = new EbayService(config, tokenStorage);
    await service.loadTokens();
    return service;
  }

  // Token management
  private get storageKey(): string {
    return this.config.appId;
  }

  private async loadTokens(): Promise<void> {
    const savedTokens = await this.tokenStorage.getTokens(this.storageKey);
    if (savedTokens) {
      this.accessToken = savedTokens.accessToken;
      this.refreshToken = savedTokens.refreshToken;
      this.tokenExpiration = savedTokens.tokenExpiration;
    }
  }

  private basicAuthHeader(): string {
    const credentials = Buffer.from(`${this.config.appId}:${this.config.certId}`).toString(
      'base64',
    );
    return `Basic ${credentials}`;
  }

  private async storeTokens(data: EbayTokenResponse): Promise<void> {
    this.accessToken = data.access_token;
    this.refreshToken = data.refresh_token;
    this.tokenExpiration = Date.now() + data.expires_in * 1000 - EXPIRY_MARGIN_MS;

    await this.tokenStorage.saveTokens(this.storageKey, {
      accessToken: this.accessToken,
      refreshToken: this.refreshToken,
      tokenExpiration: this.tokenExpiration,
    });
  }

  async refreshAccessToken(): Promise<void> {
    let data: EbayTokenResponse;
    try {
      const response = await axios.post<EbayTokenResponse>(
        `${this.baseUrl}/identity/v1/oauth2/token`,
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: String(this.refreshToken),
          scope: this.getRequiredScopes(),
        }).toString(),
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
    return [
      'https://api.ebay.com/oauth/api_scope',
      'https://api.ebay.com/oauth/api_scope/sell.inventory',
      'https://api.ebay.com/oauth/api_scope/sell.inventory.readonly',
    ].join(' ');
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
        new URLSearchParams({
          grant_type: 'authorization_code',
          code: authorizationCode,
          redirect_uri: this.config.ruName,
        }).toString(),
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
