import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SRC_DIR = __dirname;
const ALLOWED_DIR = path.join(SRC_DIR, 'config', 'env');

const listSourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSourceFiles(fullPath);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [fullPath] : [];
  });

const listAllFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    return entry.isDirectory() ? listAllFiles(fullPath) : [fullPath];
  });

describe('architecture', () => {
  it('should only contain TypeScript files in src (no .js)', () => {
    const offenders = listAllFiles(SRC_DIR)
      .filter((file) => !file.endsWith('.ts'))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should only read process.env inside src/config/env', () => {
    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => !file.startsWith(`${ALLOWED_DIR}${path.sep}`))
      .filter((file) => /process\.env/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });
});
