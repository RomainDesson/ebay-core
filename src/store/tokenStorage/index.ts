import { promises as fs } from 'node:fs';
import path from 'node:path';
import { toLogSafe } from '../../errors';

export interface StoredTokens {
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiration: number | null;
  savedAt?: number;
}

type TokenFile = Record<string, StoredTokens>;

export class TokenStorage {
  private readonly filePath: string;

  /** @param storagePath folder holding tokens.json (defaults to the project root). */
  constructor(storagePath?: string) {
    // src/store/tokenStorage and dist/store/tokenStorage are three levels below the root.
    this.filePath = path.join(storagePath ?? path.join(__dirname, '../../..'), 'tokens.json');
  }

  async saveTokens(accountId: string, tokens: StoredTokens): Promise<void> {
    try {
      let allTokens: TokenFile = {};
      try {
        const data = await fs.readFile(this.filePath, 'utf8');
        allTokens = JSON.parse(data) as TokenFile;
      } catch {
        // The file does not exist yet
      }

      allTokens[accountId] = {
        ...tokens,
        savedAt: Date.now(),
      };

      await fs.writeFile(this.filePath, JSON.stringify(allTokens, null, 2));
    } catch (error) {
      console.error('Failed to save tokens:', toLogSafe(error));
    }
  }

  async getTokens(accountId: string): Promise<StoredTokens | null | undefined> {
    try {
      const data = await fs.readFile(this.filePath, 'utf8');
      const allTokens = JSON.parse(data) as TokenFile;
      return allTokens[accountId];
    } catch {
      return null;
    }
  }
}
