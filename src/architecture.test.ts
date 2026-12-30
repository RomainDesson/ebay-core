import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SRC_DIR = __dirname;
const ENV_DIR = path.join(SRC_DIR, 'config', 'env');
// Prisma generated code: tool output, legitimately reads process.env; never scanned.
const GENERATED_DIR = path.join(SRC_DIR, 'generated');
const STORE_DIR = path.join(SRC_DIR, 'store');
const CRYPTO_DIR = path.join(SRC_DIR, 'crypto');
const SERVICES_DIR = path.join(SRC_DIR, 'services');
const CONFIG_DIR = path.join(SRC_DIR, 'config');
const HTTP_DIR = path.join(SRC_DIR, 'http');
const EBAY_DIR = path.join(SRC_DIR, 'ebay');
const ERRORS_DIR = path.join(SRC_DIR, 'errors');
const VALIDATION_DIR = path.join(SRC_DIR, 'validation');
const LOGGING_DIR = path.join(SRC_DIR, 'logging');
// The only non-TypeScript file of src: the OpenAPI contract written by `npm run openapi`.
const OPENAPI_JSON = path.join(SRC_DIR, 'http', 'openapi.json');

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

/** eBay libraries (ebay-api, and axios it is built on) are reserved to src/ebay. */
const isEbayLibOutsideEbay = (specifier: string, file: string): boolean =>
  !isInside(file, EBAY_DIR) && (isPackage(specifier, 'ebay-api') || isPackage(specifier, 'axios'));

/** src/ebay is an outgoing adapter: no inbound adapter, no use case, no Prisma. */
const forbiddenInEbay = (specifier: string, file: string): boolean =>
  targetsAny(file, specifier, HTTP_DIR, SERVICES_DIR, GENERATED_DIR) ||
  isPackage(specifier, '@prisma/client') ||
  isPackage(specifier, '@prisma/adapter-pg');

const CONSOLE_CALL = /\bconsole\s*\./;

/** Code is TypeScript only; Markdown is the documentation next to the code. */
const ALLOWED_SRC_EXTENSIONS = ['.ts', '.md'];

/** pino is reserved to src/logging. */
const isPinoOutsideLogging = (specifier: string, file: string): boolean =>
  !isInside(file, LOGGING_DIR) && isPackage(specifier, 'pino');

/** src/logging is a leaf: it imports nothing from the rest of src. */
const forbiddenInLogging = (specifier: string, file: string): boolean => {
  const target = resolveRelative(file, specifier);
  return target !== undefined && !isInside(target, LOGGING_DIR);
};

/** src/http only reaches eBay and the database through the services. */
const forbiddenInHttp = (specifier: string, file: string): boolean =>
  targetsAny(file, specifier, STORE_DIR, EBAY_DIR, CRYPTO_DIR);

/** Specifiers imported by value (`import type` and `export type` are erased at build time). */
const valueImportsOfSource = (source: string): string[] => {
  const patterns = [
    /\bimport\s+(?!type\b)(?:[\w*{}\s,$]+\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?!type\b)[\w*{}\s,$]*\s+from\s+['"]([^'"]+)['"]/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1]));
};

/** src/http only takes the types of src/config; the config values are read in index.ts. */
const hasConfigValueImport = (source: string, file: string): string[] =>
  valueImportsOfSource(source).filter((specifier) => targetsAny(file, specifier, CONFIG_DIR));

/** The Prisma implementations of src/store (the interfaces stay importable). */
const isPrismaStoreModule = (specifier: string, file: string): boolean => {
  const target = resolveRelative(file, specifier);
  return (
    target !== undefined &&
    isInside(target, STORE_DIR) &&
    path.relative(STORE_DIR, target).startsWith('prisma')
  );
};

/** src/crypto stays standalone: packages and node: builtins only. */
const isInternalImport = (specifier: string, file: string): boolean =>
  resolveRelative(file, specifier) !== undefined;

/** src/validation stays neutral: packages and src/errors only. */
const forbiddenInValidation = (specifier: string, file: string): boolean => {
  const target = resolveRelative(file, specifier);
  return target !== undefined && !isInside(target, ERRORS_DIR) && !isInside(target, VALIDATION_DIR);
};

/** src/contract holds the response schemas: packages only, nothing internal. */
const forbiddenInContract = (specifier: string, file: string): boolean =>
  isInternalImport(specifier, file);

/** Files of src that are neither TypeScript nor Markdown, except the generated OpenAPI contract. */
const disallowedSrcFiles = (files: string[]): string[] =>
  files.filter(
    (file) => !ALLOWED_SRC_EXTENSIONS.includes(path.extname(file)) && file !== OPENAPI_JSON,
  );

/** A service folder never imports another service folder, except the shared modules. */
const SHARED_SERVICE_MODULES = ['pagination', 'oauthState', 'idempotency'];
const forbiddenCrossService = (specifier: string, file: string): boolean => {
  const target = resolveRelative(file, specifier);
  if (target === undefined || !isInside(target, SERVICES_DIR)) return false;
  const [own] = path.relative(SERVICES_DIR, file).split(path.sep);
  const [other] = path.relative(SERVICES_DIR, target).split(path.sep);
  return other !== own && !SHARED_SERVICE_MODULES.includes(other);
};

/** Listing writes of eBay the gateway must never name: only the guarded createListing exists. */
const FORBIDDEN_LISTING_WRITES = [
  'EXECUTE',
  'relistListing',
  'createSecondChanceListing',
  'createSubsidiaryListing',
  'bulkUpdateInventory',
  'AddItem',
  'AddItems',
  'AddFixedPriceItem',
  'AddSecondChanceItem',
  'RelistItem',
  'RelistFixedPriceItem',
  'AddItemFromSellingManagerTemplate',
  'AddTransactionConfirmationItem',
  'publishOffer',
  'bulkPublishOffer',
  'publishOfferByInventoryItemGroup',
];

/** The Feed API uploads listings in bulk: `client.sell.feed` or its REST path. */
const FEED_API = /\bsell\s*(\??\.|\/)\s*feed\b/;

const forbiddenListingWritesIn = (source: string): string[] => [
  ...FORBIDDEN_LISTING_WRITES.filter((word) => new RegExp(`\\b${word}\\b`).test(source)),
  ...(FEED_API.test(source) ? ['sell.feed'] : []),
];

const GRAPHQL_DIR = path.join(EBAY_DIR, 'ebayGraphql');
const GRAPHQL_MUTATION = /\bmutation(\s+[A-Za-z_]\w*)?\s*[({@]/;
const GRAPHQL_HOST = /graphqlapi/;

const hasGraphqlOutsideClient = (source: string, file: string): boolean =>
  !isInside(file, GRAPHQL_DIR) && (GRAPHQL_MUTATION.test(source) || GRAPHQL_HOST.test(source));

const GRAPHQL_CLIENT = path.join(GRAPHQL_DIR, 'index.ts');
const GRAPHQL_OPERATIONS_MODULE = path.join(GRAPHQL_DIR, 'operations');

/**
 * Uses of ebay-api's raw HTTP layer (`client.req`), which sends anything anywhere. `meta.req` is
 * the request an ebay-api error keeps, not the client.
 */
const RAW_REQUEST_USES = [
  // client.req, client?.req.post( ; meta.req excepted.
  /(?<!\bmeta\??)\.req\b(\??\.\w+\()?/,
  /\[\s*['"]req['"]\s*\]/,
  // const { req } = client
  /\{[^{}]*\breq\b[^{}]*\}\s*=\s*[\w.]*[cC]lient\b/,
  // ({ req }) => …, function send({ req }: Client) { …
  /\{[^{}()]*\breq\b[^{}()]*\}(?=\s*(:\s*[\w.<>]+\s*)?(,[^()]*)?\)\s*(:[^=;{}()]*)?(=>|\{))/,
];

const rawRequestsIn = (source: string): string[] =>
  source.match(new RegExp(RAW_REQUEST_USES.map((use) => use.source).join('|'), 'g')) ?? [];

// The one other use: sending a buyer message, which needs a timeout ebay-api's own method lacks.
const MESSAGE_SENDER = path.join(EBAY_DIR, 'ebayMessages', 'index.ts');

/** What MESSAGE_SENDER must hold, word for word: its single raw POST can only reach send_message. */
const MESSAGE_SENDER_PARTS = {
  'sandbox URL':
    /\bconst SANDBOX_URL =\s*'https:\/\/api\.sandbox\.ebay\.com\/commerce\/message\/v1\/send_message';/,
  'production URL':
    /\bconst PRODUCTION_URL =\s*'https:\/\/api\.ebay\.com\/commerce\/message\/v1\/send_message';/,
  'post target': /\.req\.post\(\s*client\.config\.sandbox \? SANDBOX_URL : PRODUCTION_URL,/,
};

/** Why `source` is not the allowed message sender; empty when it is. */
const messageSenderOffences = (source: string): string[] => {
  const uses = rawRequestsIn(source);
  return [
    ...(uses.length === 1 && uses[0] === '.req.post(' ? [] : ['not exactly one .req.post(']),
    ...Object.entries(MESSAGE_SENDER_PARTS)
      .filter(([, part]) => !part.test(source))
      .map(([name]) => name),
  ];
};

const importsOperations = (specifier: string, file: string): boolean =>
  file !== GRAPHQL_CLIENT &&
  resolveRelative(file, specifier)?.replace(/\.[jt]s$/, '') === GRAPHQL_OPERATIONS_MODULE;

const hasGraphqlAddressOutsideClient = (source: string, file: string): boolean =>
  file !== GRAPHQL_CLIENT && /\/graphql\b/i.test(source);

/** Root fields of every GraphQL mutation of a source; a root fragment spread is given as "...". */
const rootMutationFields = (source: string): string[] => {
  const fields: string[] = [];
  const header = /\bmutation\b(\s+[A-Za-z_]\w*)?\s*(\([^)]*\))?(\s*@\w+(\s*\([^)]*\))?)*\s*\{/g;
  for (const match of source.matchAll(header)) {
    let braces = 1;
    let parentheses = 0;
    const body = source.slice(match.index + match[0].length);
    for (const [token] of body.matchAll(/\.\.\.|[A-Za-z_]\w*\s*:?|[{}()]/g)) {
      if (token === '(') parentheses += 1;
      else if (token === ')') parentheses -= 1;
      else if (parentheses > 0) continue;
      else if (token === '{') braces += 1;
      else if (token === '}') braces -= 1;
      else if (braces === 1 && !token.endsWith(':')) fields.push(token.trim());
      if (braces === 0) break;
    }
  }
  return fields;
};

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

  it('should not import src/store, src/ebay nor src/crypto from src/http', () => {
    expect(forbiddenImports(sourceFilesIn('http'), forbiddenInHttp)).toEqual([]);
  });

  it('should import src/config from src/http with import type only', () => {
    const files = sourceFilesIn('http');
    // The scan sees the type import of the app (and accepts it).
    expect(files.flatMap(importsOf).some((s) => s.endsWith('config/env'))).toBe(true);

    const offenders = files.flatMap((file) =>
      hasConfigValueImport(readFileSync(file, 'utf8'), file).map(
        (specifier) => `${path.relative(SRC_DIR, file)}: ${specifier}`,
      ),
    );

    expect(offenders).toEqual([]);
  });

  it('should not import the Prisma stores from src/services nor src/ebay', () => {
    const files = [...sourceFilesIn('services'), ...sourceFilesIn('ebay')];
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, isPrismaStoreModule)).toEqual([]);
  });

  it('should import ebay-api and axios only from src/ebay', () => {
    const files = listSourceFiles(SRC_DIR);
    // The scan sees the eBay adapter's own library imports (and accepts them).
    const ebayImports = files.filter((file) => isInside(file, EBAY_DIR)).flatMap(importsOf);
    expect(ebayImports).toContain('ebay-api');

    expect(forbiddenImports(files, isEbayLibOutsideEbay)).toEqual([]);
  });

  it('should import pino only from src/logging', () => {
    const files = listSourceFiles(SRC_DIR);
    // The scan sees the logging adapter's own pino import (and accepts it).
    const loggingImports = files.filter((file) => isInside(file, LOGGING_DIR)).flatMap(importsOf);
    expect(loggingImports).toContain('pino');

    expect(forbiddenImports(files, isPinoOutsideLogging)).toEqual([]);
  });

  it('should import nothing internal from src/logging', () => {
    const files = sourceFilesIn('logging');
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, forbiddenInLogging)).toEqual([]);
  });

  it('should not call console.* outside tests (src/generated excluded)', () => {
    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => CONSOLE_CALL.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should not import src/http, src/services nor Prisma from src/ebay', () => {
    const files = sourceFilesIn('ebay');
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, forbiddenInEbay)).toEqual([]);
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

  it('should only import packages and src/errors from src/validation', () => {
    const files = sourceFilesIn('validation');
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, forbiddenInValidation)).toEqual([]);
  });

  it('should not import a service folder from another service folder', () => {
    const files = sourceFilesIn('services');
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, forbiddenCrossService)).toEqual([]);
  });

  it('should only set HTTP statuses in the error handler', () => {
    const errorHandlerDir = path.join(SRC_DIR, 'http', 'middleware', 'errorHandler');

    const offenders = sourceFilesIn('http')
      .filter((file) => !isInside(file, errorHandlerDir))
      .filter((file) => /\.status\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should only contain TypeScript and Markdown files in src (no .js, src/generated excluded)', () => {
    const offenders = disallowedSrcFiles(listAllFiles(SRC_DIR)).map((file) =>
      path.relative(SRC_DIR, file),
    );

    expect(offenders).toEqual([]);
  });

  it('should only import packages from src/contract', () => {
    const files = sourceFilesIn('contract');
    expect(files.length).toBeGreaterThan(0);

    expect(forbiddenImports(files, forbiddenInContract)).toEqual([]);
  });

  it('should only read process.env inside src/config/env (src/generated excluded)', () => {
    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => !isInside(file, ENV_DIR))
      .filter((file) => /process\.env/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should keep no trace of the legacy single-account storage (tokens.json, TokenStorage)', () => {
    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => /tokens\.json|TokenStorage/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should name no publishing mode nor other listing write in src, comments included', () => {
    const offenders = listSourceFiles(SRC_DIR).flatMap((file) =>
      forbiddenListingWritesIn(readFileSync(file, 'utf8')).map(
        (word) => `${path.relative(SRC_DIR, file)}: ${word}`,
      ),
    );

    expect(offenders).toEqual([]);
  });

  it('should keep GraphQL mutations and the GraphQL host inside src/ebay/ebayGraphql', () => {
    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => hasGraphqlOutsideClient(readFileSync(file, 'utf8'), file))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should use the raw HTTP layer of ebay-api in the GraphQL client and the message sender only', () => {
    const offenders = sourceFilesIn('ebay')
      .filter((file) => file !== GRAPHQL_CLIENT && file !== MESSAGE_SENDER)
      .filter((file) => rawRequestsIn(readFileSync(file, 'utf8')).length > 0)
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
    expect(rawRequestsIn(readFileSync(GRAPHQL_CLIENT, 'utf8'))).toEqual(['.req.post(']);
  });

  it('should post to send_message only, once, in the message sender', () => {
    expect(listSourceFiles(SRC_DIR)).toContain(MESSAGE_SENDER);

    expect(messageSenderOffences(readFileSync(MESSAGE_SENDER, 'utf8'))).toEqual([]);
  });

  it('should import the GraphQL operations from the GraphQL client only', () => {
    expect(forbiddenImports(listSourceFiles(SRC_DIR), importsOperations)).toEqual([]);
  });

  it('should write no GraphQL address outside the GraphQL client', () => {
    const offenders = listSourceFiles(SRC_DIR)
      .filter((file) => hasGraphqlAddressOutsideClient(readFileSync(file, 'utf8'), file))
      .map((file) => path.relative(SRC_DIR, file));

    expect(offenders).toEqual([]);
  });

  it('should have createListing as the only root mutation field of the GraphQL operations', () => {
    const operations = path.join(GRAPHQL_DIR, 'operations.ts');
    expect(listSourceFiles(SRC_DIR)).toContain(operations);

    expect(rootMutationFields(readFileSync(operations, 'utf8'))).toEqual(['createListing']);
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
      const file = fileIn('services', 'accountService');

      expect(forbiddenInServices('../../crypto/tokenCipher', file)).toBe(true);
      expect(forbiddenInServices('@/crypto/tokenCipher', file)).toBe(true);
      expect(forbiddenInServices('express', file)).toBe(true);
      expect(forbiddenInServices('../../store/tokenStore', file)).toBe(false);
      expect(forbiddenInServices('axios', file)).toBe(false);
    });

    it('should detect Prisma imported outside src/store', () => {
      for (const file of [fileIn('http'), fileIn('services', 'accountService'), fileIn()]) {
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

      expect(forbiddenInStore('../../services/accountService', file)).toBe(true);
      expect(forbiddenInStore('../../http/app', file)).toBe(true);
      expect(forbiddenInStore('@/http/errorStatus', file)).toBe(true);
      expect(forbiddenInStore('../tokenStore', file)).toBe(false);
      expect(forbiddenInStore('../../crypto/tokenCipher', file)).toBe(false);
    });

    it('should detect ebay-api or axios imported outside src/ebay', () => {
      for (const file of [fileIn('http'), fileIn('services', 'accountService'), fileIn()]) {
        expect(isEbayLibOutsideEbay('ebay-api', file)).toBe(true);
        expect(isEbayLibOutsideEbay('ebay-api/lib/errors', file)).toBe(true);
        expect(isEbayLibOutsideEbay('axios', file)).toBe(true);
      }
      expect(isEbayLibOutsideEbay('ebay-api', fileIn('ebay', 'ebayClient'))).toBe(false);
      expect(isEbayLibOutsideEbay('axios', fileIn('ebay', 'ebayErrors'))).toBe(false);
      expect(isEbayLibOutsideEbay('axios-like', fileIn('services'))).toBe(false);
    });

    it('should detect pino imported outside src/logging', () => {
      for (const file of [fileIn('http'), fileIn('services', 'accountService'), fileIn()]) {
        expect(isPinoOutsideLogging('pino', file)).toBe(true);
        expect(isPinoOutsideLogging('pino/file', file)).toBe(true);
      }
      expect(isPinoOutsideLogging('pino', fileIn('logging'))).toBe(false);
      expect(isPinoOutsideLogging('pino-like', fileIn('http'))).toBe(false);
    });

    it('should detect an internal import from src/logging', () => {
      const file = fileIn('logging');

      expect(forbiddenInLogging('../errors', file)).toBe(true);
      expect(forbiddenInLogging('@/config/env', file)).toBe(true);
      expect(forbiddenInLogging('.', file)).toBe(false);
      expect(forbiddenInLogging('./index', file)).toBe(false);
      expect(forbiddenInLogging('pino', file)).toBe(false);
      expect(forbiddenInLogging('node:stream', file)).toBe(false);
    });

    it('should detect a console call', () => {
      const pattern = CONSOLE_CALL;

      expect(pattern.test("console.log('x')")).toBe(true);
      expect(pattern.test('console . error(e)')).toBe(true);
      expect(pattern.test('const consoleLike = 1')).toBe(false);
    });

    it('should detect src/http, src/services or Prisma imported from src/ebay', () => {
      const file = fileIn('ebay', 'ebayClient');

      expect(forbiddenInEbay('../../http/app', file)).toBe(true);
      expect(forbiddenInEbay('@/services/accountService', file)).toBe(true);
      expect(forbiddenInEbay('../../generated/prisma/client', file)).toBe(true);
      expect(forbiddenInEbay('@prisma/client', file)).toBe(true);
      expect(forbiddenInEbay('../../store/tokenStore', file)).toBe(false);
      expect(forbiddenInEbay('../../errors', file)).toBe(false);
      expect(forbiddenInEbay('ebay-api', file)).toBe(false);
    });

    it('should detect src/store, src/ebay or src/crypto imported from src/http', () => {
      const file = fileIn('http', 'routes');

      expect(forbiddenInHttp('../../store/tokenStore', file)).toBe(true);
      expect(forbiddenInHttp('../../ebay', file)).toBe(true);
      expect(forbiddenInHttp('@/ebay/ebayClient', file)).toBe(true);
      expect(forbiddenInHttp('../../crypto/tokenCipher', file)).toBe(true);
      expect(forbiddenInHttp('../../services/accountService', file)).toBe(false);
      expect(forbiddenInHttp('../../errors', file)).toBe(false);
    });

    it('should detect a value import of src/config but not a type import', () => {
      const file = fileIn('http', 'app');

      expect(hasConfigValueImport("import { loadConfig } from '../../config/env';", file)).toEqual([
        '../../config/env',
      ]);
      expect(
        hasConfigValueImport("import type { HttpConfig } from '../../config/env';", file),
      ).toEqual([]);
      expect(hasConfigValueImport("export { x } from '@/config/env';", file)).toEqual([
        '@/config/env',
      ]);
      expect(hasConfigValueImport("export type { X } from '@/config/env';", file)).toEqual([]);
      expect(hasConfigValueImport("import express from 'express';", file)).toEqual([]);
      expect(hasConfigValueImport("import { a } from '../errors';", file)).toEqual([]);
    });

    it('should detect a Prisma store module but accept the store interfaces', () => {
      const file = fileIn('services', 'accountService');

      expect(isPrismaStoreModule('../../store/prismaAccountStore', file)).toBe(true);
      expect(isPrismaStoreModule('@/store/prismaClient', file)).toBe(true);
      expect(isPrismaStoreModule('../../store/accountStore', file)).toBe(false);
      expect(isPrismaStoreModule('../../store/tokenStore', file)).toBe(false);
      expect(isPrismaStoreModule('../../errors', file)).toBe(false);
      expect(isPrismaStoreModule('prisma-like', file)).toBe(false);
    });

    it('should detect an internal module other than src/errors imported from src/validation', () => {
      const file = fileIn('validation');

      expect(forbiddenInValidation('../services/accountService', file)).toBe(true);
      expect(forbiddenInValidation('@/ebay', file)).toBe(true);
      expect(forbiddenInValidation('../store/accountStore', file)).toBe(true);
      expect(forbiddenInValidation('../errors', file)).toBe(false);
      expect(forbiddenInValidation('./helpers', file)).toBe(false);
      expect(forbiddenInValidation('zod', file)).toBe(false);
    });

    it('should detect an internal import from src/contract', () => {
      const file = fileIn('contract');

      expect(forbiddenInContract('../errors', file)).toBe(true);
      expect(forbiddenInContract('@/services/pagination', file)).toBe(true);
      expect(forbiddenInContract('./account', file)).toBe(true);
      expect(forbiddenInContract('zod', file)).toBe(false);
    });

    it('should accept only src/http/openapi.json as a non-TypeScript file', () => {
      const other = path.join(SRC_DIR, 'http', 'other.json');
      const script = path.join(SRC_DIR, 'index.js');

      expect(disallowedSrcFiles([OPENAPI_JSON])).toEqual([]);
      expect(disallowedSrcFiles([other, script])).toEqual([other, script]);
      expect(disallowedSrcFiles([path.join(SRC_DIR, 'config', 'openapi.json')])).toHaveLength(1);
    });

    it('should detect a publishing mode or another listing write, comments included', () => {
      expect(forbiddenListingWritesIn("{ operationMode: 'EXECUTE' }")).toEqual(['EXECUTE']);
      expect(forbiddenListingWritesIn('// Trading AddFixedPriceItem')).toEqual([
        'AddFixedPriceItem',
      ]);
      expect(forbiddenListingWritesIn('publishOffer(); relistListing();')).toEqual([
        'relistListing',
        'publishOffer',
      ]);
      expect(forbiddenListingWritesIn('executeQuery(); updateListing(); endListing();')).toEqual(
        [],
      );
    });

    it('should detect the other Trading calls that create or relist, and the Feed API', () => {
      for (const call of ['AddItemFromSellingManagerTemplate', 'AddTransactionConfirmationItem']) {
        expect(forbiddenListingWritesIn(`client.trading.${call}({})`)).toEqual([call]);
      }
      expect(forbiddenListingWritesIn('client.sell.feed.createTask()')).toEqual(['sell.feed']);
      expect(forbiddenListingWritesIn("post('/sell/feed/v1/task')")).toEqual(['sell.feed']);
      expect(forbiddenListingWritesIn('client.sell.fulfillment; sell.feedback')).toEqual([]);
    });

    it('should detect a use of the raw HTTP layer of ebay-api', () => {
      expect(rawRequestsIn('client.req.post(url, body)')).toEqual(['.req.post(']);
      expect(rawRequestsIn('api?.req?.instance')).toEqual(['.req']);
      expect(rawRequestsIn("client['req']")).toEqual(["['req']"]);
      expect(rawRequestsIn('const { req } = client;')).toHaveLength(1);
      expect(rawRequestsIn('const { config, req: send } = this.client;')).toHaveLength(1);
      expect(rawRequestsIn('withAccount(id, ({ req }) => req.post(url));')).toHaveLength(1);
      expect(rawRequestsIn('async ({ config, req }: EbayApiClient) => {}')).toHaveLength(1);
      expect(rawRequestsIn('function send({ req: raw }: EbayApiClient) {}')).toHaveLength(1);
      expect(rawRequestsIn('log({ req }); const sent = { req };')).toEqual([]);
      expect(rawRequestsIn('meta.req?.url; meta?.req; request.post(); client.required')).toEqual(
        [],
      );
    });

    it('should accept one POST to send_message in the message sender, and nothing else', () => {
      const urls = `
        const SANDBOX_URL = 'https://api.sandbox.ebay.com/commerce/message/v1/send_message';
        const PRODUCTION_URL = 'https://api.ebay.com/commerce/message/v1/send_message';
      `;
      const post =
        'client.req.post(client.config.sandbox ? SANDBOX_URL : PRODUCTION_URL, body, options);';

      expect(messageSenderOffences(urls + post)).toEqual([]);
      expect(messageSenderOffences(urls + post + post)).toEqual(['not exactly one .req.post(']);
      expect(messageSenderOffences(`${urls}${post} client.req.get(url);`)).toEqual([
        'not exactly one .req.post(',
      ]);
      expect(messageSenderOffences(`${urls}client.req.post(url, body);`)).toEqual(['post target']);
      expect(messageSenderOffences(urls.replaceAll('send_message', 'other') + post)).toEqual([
        'sandbox URL',
        'production URL',
      ]);
    });

    it('should detect the GraphQL operations imported from another file', () => {
      const other = fileIn('ebay', 'ebayListings');

      expect(importsOperations('../ebayGraphql/operations', other)).toBe(true);
      expect(importsOperations('@/ebay/ebayGraphql/operations.ts', other)).toBe(true);
      expect(importsOperations('./operations', fileIn('ebay', 'ebayGraphql'))).toBe(true);
      expect(importsOperations('./operations', GRAPHQL_CLIENT)).toBe(false);
      expect(importsOperations('../ebayGraphql', other)).toBe(false);
    });

    it('should detect a GraphQL address outside the GraphQL client', () => {
      const other = fileIn('ebay', 'ebayGraphql');

      expect(hasGraphqlAddressOutsideClient('https://api.ebay.com/graphql', other)).toBe(true);
      expect(hasGraphqlAddressOutsideClient("base + '/graphql'", other)).toBe(true);
      expect(hasGraphqlAddressOutsideClient("from '../ebayGraphql'", other)).toBe(false);
      expect(hasGraphqlAddressOutsideClient('/graphql', GRAPHQL_CLIENT)).toBe(false);
    });

    it('should detect GraphQL outside src/ebay/ebayGraphql', () => {
      const outside = fileIn('ebay', 'ebayListings');

      expect(hasGraphqlOutsideClient('mutation End($id: ID!) { a }', outside)).toBe(true);
      expect(hasGraphqlOutsideClient('mutation { a }', outside)).toBe(true);
      expect(hasGraphqlOutsideClient('mutation @cached { a }', outside)).toBe(true);
      expect(hasGraphqlOutsideClient('mutation End @cached { a }', outside)).toBe(true);
      expect(hasGraphqlOutsideClient('https://graphqlapi.ebay.com', outside)).toBe(true);
      expect(hasGraphqlOutsideClient('// no mutation of the status', outside)).toBe(false);
      expect(hasGraphqlOutsideClient('mutation End($id: ID!)', fileIn('ebay', 'ebayGraphql'))).toBe(
        false,
      );
    });

    it('should read the root fields of GraphQL mutations', () => {
      expect(
        rootMutationFields(
          'mutation A($i: I!) { createListing(input: { a: $i }) { listing { listingId } } }',
        ),
      ).toEqual(['createListing']);
      expect(
        rootMutationFields('mutation B { createListing { a } x: endListing { b } updateListing }'),
      ).toEqual(['createListing', 'endListing', 'updateListing']);
      expect(rootMutationFields('mutation D($i: I!) @a(x: $i) @b { endListing { a } }')).toEqual([
        'endListing',
      ]);
      expect(rootMutationFields('mutation { ...Writes } mutation C { publish }')).toEqual([
        '...',
        'Writes',
        'publish',
      ]);
    });

    it('should detect a service folder imported from another one', () => {
      const file = fileIn('services', 'listingService');

      expect(forbiddenCrossService('../accountService/schemas', file)).toBe(true);
      expect(forbiddenCrossService('@/services/accountService', file)).toBe(true);
      expect(forbiddenCrossService('../pagination', file)).toBe(false);
      expect(forbiddenCrossService('../oauthState', file)).toBe(false);
      expect(forbiddenCrossService('../idempotency', file)).toBe(false);
      expect(forbiddenCrossService('./schemas', file)).toBe(false);
      expect(forbiddenCrossService('../../validation', file)).toBe(false);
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
