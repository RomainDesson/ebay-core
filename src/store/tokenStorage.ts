import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface StoredTokens {
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiration: number | null;
  savedAt?: number;
}

type TokenFile = Record<string, StoredTokens>;

export class TokenStorage {
  private readonly filePath: string;

  constructor() {
    // src/store and dist/store are both two levels below the project root.
    this.filePath = process.env.STORAGE_PATH
      ? path.join(process.env.STORAGE_PATH, 'tokens.json')
      : path.join(__dirname, '../../tokens.json');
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
      console.error('Erreur lors de la sauvegarde des tokens:', error);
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

const tokenStorage = new TokenStorage();

export default tokenStorage;
