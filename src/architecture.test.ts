import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SRC_DIR = __dirname;
const ALLOWED_DIR = path.join(SRC_DIR, 'config', 'env');
// Prisma generated code legitimately reads process.env.
const GENERATED_DIR = path.join(SRC_DIR, 'generated');
const SERVICES_DIR = path.join(SRC_DIR, 'services');
const CRYPTO_DIR = path.join(SRC_DIR, 'crypto');

/** Every module specifier of static imports/exports, dynamic imports and require calls. */
const importSpecifiers = (source: string): string[] =>
  [
    ...source.matchAll(/\b(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"]+)['"]/g),
    ...source.matchAll(/\bimport\s*['"]([^'"]+)['"]/g),
    ...source.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
  ].map((match) => match[1]);

/** Absolute path of a relative or `@/` specifier; null for packages. */
const resolveSpecifier = (file: string, specifier: string): string | null => {
  if (specifier.startsWith('@/')) return path.join(SRC_DIR, specifier.slice(2));
  if (specifier.startsWith('.')) return path.resolve(path.dirname(file), specifier);
  return null;
};

const isInside = (file: string, dir: string) =>
  file === dir || file.startsWith(`${dir}${path.sep}`);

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

  it('should not import src/crypto from src/services', () => {
    const offenders = listSourceFiles(SERVICES_DIR).flatMap((file) =>
      importSpecifiers(readFileSync(file, 'utf8'))
        .filter((specifier) => {
          const target = resolveSpecifier(file, specifier);
          return target !== null && isInside(target, CRYPTO_DIR);
        })
        .map((specifier) => `${path.relative(SRC_DIR, file)} -> ${specifier}`),
    );

    expect(offenders).toEqual([]);
  });
});
