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

/** Module specifiers of every import / export-from / require / dynamic import of a file. */
const importsOf = (file: string): string[] => {
  const source = readFileSync(file, 'utf8');
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?[\w*{}\s,$]*\s+from\s+['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1]));
};

/** Absolute path targeted by a relative specifier, or undefined for a package. */
const resolveRelative = (file: string, specifier: string): string | undefined =>
  specifier.startsWith('.') ? path.resolve(path.dirname(file), specifier) : undefined;

const isInside = (target: string, dir: string): boolean =>
  target === dir || target.startsWith(`${dir}${path.sep}`);

const isPackage = (specifier: string, name: string): boolean =>
  specifier === name || specifier.startsWith(`${name}/`);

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
    const storeDir = path.join(SRC_DIR, 'store');

    const offenders = forbiddenImports(sourceFilesIn('http'), (specifier, file) => {
      const target = resolveRelative(file, specifier);
      if (target !== undefined) return isInside(target, storeDir);
      return isPackage(specifier, 'axios') || isPackage(specifier, 'ebay-api');
    });

    expect(offenders).toEqual([]);
  });

  it('should not import express from src/services', () => {
    const offenders = forbiddenImports(sourceFilesIn('services'), (specifier) =>
      isPackage(specifier, 'express'),
    );

    expect(offenders).toEqual([]);
  });

  it('should only set HTTP statuses in the error handler', () => {
    const errorHandlerDir = path.join(SRC_DIR, 'http', 'middleware', 'errorHandler');

    const offenders = sourceFilesIn('http')
      .filter((file) => !isInside(file, errorHandlerDir))
      .filter((file) => /\.status\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  describe('import detection (self-check)', () => {
    it('should find every kind of module specifier', () => {
      const sample = path.join(__dirname, 'architecture.test.ts');

      expect(importsOf(sample)).toEqual(expect.arrayContaining(['node:fs', 'node:path']));
    });
  });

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
