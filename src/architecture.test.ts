import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SRC_DIR = __dirname;
const ALLOWED_DIR = path.join(SRC_DIR, 'config', 'env');
// Prisma generated code legitimately reads process.env.
const GENERATED_DIR = path.join(SRC_DIR, 'generated');

const listSourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return fullPath === GENERATED_DIR ? [] : listSourceFiles(fullPath);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [fullPath] : [];
  });

describe('architecture', () => {
  it('should only read process.env inside src/config/env', () => {
    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => !file.startsWith(`${ALLOWED_DIR}${path.sep}`))
      .filter((file) => /process\.env/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });
});
