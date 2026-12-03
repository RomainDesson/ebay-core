import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SRC_DIR = __dirname;
const ENV_DIR = path.join(SRC_DIR, 'config', 'env');
// Prisma generated code: tool output, legitimately reads process.env; never scanned.
const GENERATED_DIR = path.join(SRC_DIR, 'generated');
const STORE_DIR = path.join(SRC_DIR, 'store');
const CRYPTO_DIR = path.join(SRC_DIR, 'crypto');
const SERVICES_DIR = path.join(SRC_DIR, 'services');
const HTTP_DIR = path.join(SRC_DIR, 'http');

/** Production .ts files under `dir` (tests and src/generated excluded). */
const listSourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return fullPath === GENERATED_DIR ? [] : listSourceFiles(fullPath);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [fullPath] : [];
  });

/** Every file under `dir` except src/generated. */
const listAllFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return fullPath === GENERATED_DIR ? [] : listAllFiles(fullPath);
    return [fullPath];
  });

/** Module specifiers of every import / export-from / require / dynamic import of a source. */
const importsOfSource = (source: string): string[] => {
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?[\w*{}\s,$]*\s+from\s+['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1]));
};

const importsOf = (file: string): string[] => importsOfSource(readFileSync(file, 'utf8'));

/** Absolute path targeted by a relative or `@/` specifier, or undefined for a package. */
const resolveRelative = (file: string, specifier: string): string | undefined => {
  if (specifier.startsWith('@/')) return path.join(SRC_DIR, specifier.slice(2));
  if (specifier.startsWith('.')) return path.resolve(path.dirname(file), specifier);
  return undefined;
};

const isInside = (target: string, dir: string): boolean =>
  target === dir || target.startsWith(`${dir}${path.sep}`);

const isPackage = (specifier: string, name: string): boolean =>
  specifier === name || specifier.startsWith(`${name}/`);

/** True when `specifier`, imported from `file`, targets a module inside one of `dirs`. */
const targetsAny = (file: string, specifier: string, ...dirs: string[]): boolean => {
  const target = resolveRelative(file, specifier);
  return target !== undefined && dirs.some((dir) => isInside(target, dir));
};

const sourceFilesIn = (...segments: string[]): string[] => {
  const dir = path.join(SRC_DIR, ...segments);
  return listSourceFiles(dir);
};

/** Lists `file: specifier` for every import of `files` matching `isForbidden`. */
const forbiddenImports = (
  files: string[],
  isForbidden: (specifier: string, file: string) => boolean,
): string[] =>
  files.flatMap((file) =>
    importsOf(file)
      .filter((specifier) => isForbidden(specifier, file))
      .map((specifier) => `${path.relative(SRC_DIR, file)}: ${specifier}`),
  );

// Rules shared between the scans below and their self-checks.

const forbiddenInServices = (specifier: string, file: string): boolean =>
  isPackage(specifier, 'express') || targetsAny(file, specifier, CRYPTO_DIR);

/** Prisma packages and the generated client are reserved to src/store. */
const isPrismaOutsideStore = (specifier: string, file: string): boolean =>
  !isInside(file, STORE_DIR) &&
  (isPackage(specifier, '@prisma/client') ||
    isPackage(specifier, '@prisma/adapter-pg') ||
    targetsAny(file, specifier, GENERATED_DIR));

const forbiddenInStore = (specifier: string, file: string): boolean =>
  targetsAny(file, specifier, SERVICES_DIR, HTTP_DIR);

/** src/crypto stays standalone: packages and node: builtins only. */
const isInternalImport = (specifier: string, file: string): boolean =>
  resolveRelative(file, specifier) !== undefined;

describe('architecture', () => {
  it('should have no import or require at all in src/errors', () => {
    const files = sourceFilesIn('errors');
    expect(files.length).toBeGreaterThan(0);

    const offenders = files
      .filter((file) => {
        const source = readFileSync(file, 'utf8');
        return (
          /^\s*import\b/m.test(source) ||
          /\brequire\s*\(/.test(source) ||
          /\bimport\s*\(/.test(source) ||
          /^\s*export\s.*\sfrom\s/m.test(source)
        );
      })
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should not import internal modules outside src/config from src/config', () => {
    const configDir = path.join(SRC_DIR, 'config');

    const offenders = forbiddenImports(sourceFilesIn('config'), (specifier, file) => {
      const target = resolveRelative(file, specifier);
      return target !== undefined && !isInside(target, configDir);
    });

    expect(offenders).toEqual([]);
  });

  it('should not import store/, axios nor ebay-api from src/http', () => {
    const offenders = forbiddenImports(sourceFilesIn('http'), (specifier, file) => {
      if (resolveRelative(file, specifier) !== undefined) {
        return targetsAny(file, specifier, STORE_DIR);
      }
      return isPackage(specifier, 'axios') || isPackage(specifier, 'ebay-api');
    });

    expect(offenders).toEqual([]);
  });

  it('should not import express nor src/crypto from src/services', () => {
    const files = sourceFilesIn('services');
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, forbiddenInServices)).toEqual([]);
  });

  it('should import @prisma/client, @prisma/adapter-pg and src/generated only from src/store', () => {
    const files = listSourceFiles(SRC_DIR);
    // The scan sees the store's own Prisma imports (and accepts them).
    const storeImports = files.filter((file) => isInside(file, STORE_DIR)).flatMap(importsOf);
    expect(storeImports).toContain('@prisma/adapter-pg');

    expect(forbiddenImports(files, isPrismaOutsideStore)).toEqual([]);
  });

  it('should not import src/services nor src/http from src/store', () => {
    const files = sourceFilesIn('store');
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, forbiddenInStore)).toEqual([]);
  });

  it('should only import packages and node: builtins from src/crypto', () => {
    const files = sourceFilesIn('crypto');
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, isInternalImport)).toEqual([]);
  });

  it('should only set HTTP statuses in the error handler', () => {
    const errorHandlerDir = path.join(SRC_DIR, 'http', 'middleware', 'errorHandler');

    const offenders = sourceFilesIn('http')
      .filter((file) => !isInside(file, errorHandlerDir))
      .filter((file) => /\.status\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should only contain TypeScript files in src (no .js, src/generated excluded)', () => {
    const offenders = listAllFiles(SRC_DIR)
      .filter((file) => !file.endsWith('.ts'))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should only read process.env inside src/config/env (src/generated excluded)', () => {
    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => !isInside(file, ENV_DIR))
      .filter((file) => /process\.env/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  describe('self-checks', () => {
    const fileIn = (...segments: string[]) => path.join(SRC_DIR, ...segments, 'sample.ts');

    it('should find every kind of module specifier', () => {
      const sample = path.join(__dirname, 'architecture.test.ts');

      expect(importsOf(sample)).toEqual(expect.arrayContaining(['node:fs', 'node:path']));
      expect(
        importsOfSource(`
          import a from 'pkg-a';
          import type { B } from "pkg-b";
          import 'pkg-c';
          export { d } from 'pkg-d';
          const e = require('pkg-e');
          const f = await import('pkg-f');
        `),
      ).toEqual(expect.arrayContaining(['pkg-a', 'pkg-b', 'pkg-c', 'pkg-d', 'pkg-e', 'pkg-f']));
    });

    it('should never scan src/generated nor test files', () => {
      const scanned = listSourceFiles(SRC_DIR);

      expect(scanned.some((file) => isInside(file, GENERATED_DIR))).toBe(false);
      expect(scanned.some((file) => file.endsWith('.test.ts'))).toBe(false);
      expect(listAllFiles(SRC_DIR).some((file) => isInside(file, GENERATED_DIR))).toBe(false);
    });

    it('should detect src/crypto imported from src/services', () => {
      const file = fileIn('services', 'ebayService');

      expect(forbiddenInServices('../../crypto/tokenCipher', file)).toBe(true);
      expect(forbiddenInServices('@/crypto/tokenCipher', file)).toBe(true);
      expect(forbiddenInServices('express', file)).toBe(true);
      expect(forbiddenInServices('../../store/tokenStore', file)).toBe(false);
      expect(forbiddenInServices('axios', file)).toBe(false);
    });

    it('should detect Prisma imported outside src/store', () => {
      for (const file of [fileIn('http'), fileIn('services', 'ebayService'), fileIn()]) {
        expect(isPrismaOutsideStore('@prisma/client', file)).toBe(true);
        expect(isPrismaOutsideStore('@prisma/client/runtime', file)).toBe(true);
        expect(isPrismaOutsideStore('@prisma/adapter-pg', file)).toBe(true);
        expect(isPrismaOutsideStore('@/generated/prisma/client', file)).toBe(true);
      }
      expect(isPrismaOutsideStore('../generated/prisma/client', fileIn('http'))).toBe(true);
      expect(isPrismaOutsideStore('./generated/prisma/client', fileIn())).toBe(true);
    });

    it('should accept Prisma inside src/store and unrelated imports elsewhere', () => {
      const storeFile = fileIn('store', 'prismaClient');

      expect(isPrismaOutsideStore('@prisma/adapter-pg', storeFile)).toBe(false);
      expect(isPrismaOutsideStore('../../generated/prisma/client', storeFile)).toBe(false);
      expect(isPrismaOutsideStore('@prisma-like/client', fileIn('http'))).toBe(false);
      expect(isPrismaOutsideStore('../store/tokenStore', fileIn('services'))).toBe(false);
    });

    it('should detect src/services or src/http imported from src/store', () => {
      const file = fileIn('store', 'prismaTokenStore');

      expect(forbiddenInStore('../../services/ebayService', file)).toBe(true);
      expect(forbiddenInStore('../../http/app', file)).toBe(true);
      expect(forbiddenInStore('@/http/errorStatus', file)).toBe(true);
      expect(forbiddenInStore('../tokenStore', file)).toBe(false);
      expect(forbiddenInStore('../../crypto/tokenCipher', file)).toBe(false);
    });

    it('should detect any internal module imported from src/crypto', () => {
      const file = fileIn('crypto', 'tokenCipher');

      expect(isInternalImport('../../errors', file)).toBe(true);
      expect(isInternalImport('./helpers', file)).toBe(true);
      expect(isInternalImport('@/config/env', file)).toBe(true);
      expect(isInternalImport('node:crypto', file)).toBe(false);
      expect(isInternalImport('zod', file)).toBe(false);
    });
  });
});
