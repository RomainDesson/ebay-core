import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { type StoredTokens, TokenStorage } from '.';

const tokens = (accessToken: string): StoredTokens => ({
  accessToken,
  refreshToken: `refresh-${accessToken}`,
  tokenExpiration: 1_700_000_000_000,
});

describe('TokenStorage', () => {
  let dir: string;
  let filePath: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ebay-core-tokens-'));
    filePath = path.join(dir, 'tokens.json');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('should write tokens.json inside the given storage path', async () => {
    const storage = new TokenStorage(dir);

    await storage.saveTokens('acc-1', tokens('a1'));

    const content = JSON.parse(await fs.readFile(filePath, 'utf8'));
    expect(content['acc-1']).toMatchObject(tokens('a1'));
    expect(typeof content['acc-1'].savedAt).toBe('number');
  });

  it('should not read STORAGE_PATH from process.env', async () => {
    const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ebay-core-other-'));
    const original = process.env.STORAGE_PATH;
    process.env.STORAGE_PATH = otherDir;
    try {
      await new TokenStorage(dir).saveTokens('acc-1', tokens('a1'));

      await expect(fs.access(filePath)).resolves.toBeUndefined();
      await expect(fs.access(path.join(otherDir, 'tokens.json'))).rejects.toThrow();
    } finally {
      if (original === undefined) delete process.env.STORAGE_PATH;
      else process.env.STORAGE_PATH = original;
      await fs.rm(otherDir, { recursive: true, force: true });
    }
  });

  it('should round-trip saved tokens', async () => {
    const storage = new TokenStorage(dir);

    await storage.saveTokens('acc-1', tokens('a1'));

    expect(await storage.getTokens('acc-1')).toMatchObject(tokens('a1'));
  });

  it('should return null when the file does not exist', async () => {
    expect(await new TokenStorage(dir).getTokens('acc-1')).toBeNull();
  });

  it('should return undefined for an unknown account in an existing file', async () => {
    const storage = new TokenStorage(dir);
    await storage.saveTokens('acc-1', tokens('a1'));

    expect(await storage.getTokens('unknown')).toBeUndefined();
  });

  it('should keep other accounts when saving', async () => {
    await fs.writeFile(filePath, JSON.stringify({ 'acc-0': tokens('a0') }));
    const storage = new TokenStorage(dir);

    await storage.saveTokens('acc-1', tokens('a1'));

    expect(await storage.getTokens('acc-0')).toEqual(tokens('a0'));
    expect(await storage.getTokens('acc-1')).toMatchObject(tokens('a1'));
  });

  it('should overwrite the tokens of an existing account', async () => {
    const storage = new TokenStorage(dir);
    await storage.saveTokens('acc-1', tokens('old'));

    await storage.saveTokens('acc-1', tokens('new'));

    expect(await storage.getTokens('acc-1')).toMatchObject(tokens('new'));
  });
  it('should log and not throw when writing fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const storage = new TokenStorage(path.join(dir, 'missing-folder'));

    await expect(storage.saveTokens('acc-1', tokens('a1'))).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ code: 'ENOENT' }),
    );
  });

  it('should log and not throw when the storage path is a file', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const notADir = path.join(dir, 'plain-file');
    await fs.writeFile(notADir, 'x');

    await new TokenStorage(notADir).saveTokens('acc-1', tokens('a1'));

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(notADir, 'utf8')).toBe('x');
  });

  it('should log a write failure through toLogSafe (message kept, extra properties dropped)', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failure = Object.assign(new Error('disk full'), { secret: 'SECRET_STORAGE_MARKER' });
    jest.spyOn(fs, 'writeFile').mockRejectedValue(failure);

    await expect(new TokenStorage(dir).saveTokens('acc-1', tokens('a1'))).resolves.toBeUndefined();

    const output = errorSpy.mock.calls
      .flat()
      .map((arg) => inspect(arg, { depth: Infinity }))
      .join('\n');
    expect(output).toContain('disk full');
    expect(output).not.toContain('SECRET_STORAGE_MARKER');
    expect(errorSpy.mock.calls.flat()).not.toContain(failure);
  });

  it('should default to tokens.json at the project root (no real I/O)', async () => {
    // Never touch the real root tokens.json: both readFile and writeFile are stubbed.
    const projectRootFile = path.resolve(__dirname, '../../..', 'tokens.json');
    const readSpy = jest
      .spyOn(fs, 'readFile')
      .mockResolvedValue(JSON.stringify({ 'acc-1': tokens('root') }));
    const writeSpy = jest.spyOn(fs, 'writeFile').mockResolvedValue();
    const storage = new TokenStorage();

    expect(await storage.getTokens('acc-1')).toEqual(tokens('root'));
    expect(readSpy).toHaveBeenCalledWith(projectRootFile, 'utf8');

    await storage.saveTokens('acc-2', tokens('a2'));
    expect(writeSpy).toHaveBeenCalledWith(projectRootFile, expect.any(String));
  });
});
