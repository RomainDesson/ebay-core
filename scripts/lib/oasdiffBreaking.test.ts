import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const FILTER = join(__dirname, 'oasdiffBreaking.jq');

type Change = {
  id: string;
  text: string;
  comment: string;
  level: number;
  operation: string;
  operationId: string;
  path: string;
  section: string;
  fingerprint: string;
};

type Result = { ignored: Change[]; blocking: Change[] };

const ENUM_ADDED = 'response-property-enum-value-added';

const change = (overrides: Partial<Change>): Change => ({
  id: ENUM_ADDED,
  text: 'added the new `X` enum value to the `error/code` response property for the response status `409`',
  comment: '',
  level: 3,
  operation: 'POST',
  operationId: 'shipOrder',
  path: '/accounts/{id}/orders/{orderId}/shipping',
  section: 'paths',
  fingerprint: 'abc123',
  ...overrides,
});

const errorCodeAdded = (
  code: string,
  status: string,
  operation: string,
  operationId: string,
  path: string,
): Change =>
  change({
    text: `added the new \`${code}\` enum value to the \`error/code\` response property for the response status \`${status}\``,
    operation,
    operationId,
    path,
    fingerprint: `${operationId}-${code}`,
  });

const enumAddedOn = (property: string): Change =>
  change({
    text: `added the new \`NEW_VALUE\` enum value to the \`${property}\` response property for the response status \`200\``,
    operationId: 'getOrder',
    operation: 'GET',
    path: '/accounts/{id}/orders/{orderId}',
  });

const runFilter = (changes: Change[]): Result =>
  JSON.parse(
    execFileSync('jq', ['-f', FILTER], { input: JSON.stringify(changes), encoding: 'utf8' }),
  ) as Result;

describe('oasdiffBreaking filter', () => {
  describe('error codes added to the response enum', () => {
    it('should ignore the 6 real entries of the failed run and block nothing', () => {
      // Given
      const changes = [
        ['IDEMPOTENCY_IN_PROGRESS', '409'],
        ['IDEMPOTENCY_KEY_REUSED', '422'],
      ].flatMap(([code, status]) => [
        errorCodeAdded(code, status, 'PATCH', 'updateListing', '/accounts/{id}/listings/{itemId}'),
        errorCodeAdded(
          code,
          status,
          'PATCH',
          'updateVariation',
          '/accounts/{id}/listings/{itemId}/variations/{sku}',
        ),
        errorCodeAdded(
          code,
          status,
          'POST',
          'shipOrder',
          '/accounts/{id}/orders/{orderId}/shipping',
        ),
      ]);

      // When
      const result = runFilter(changes);

      // Then
      expect(result.blocking).toEqual([]);
      expect(result.ignored).toEqual(changes);
      expect(result.ignored).toHaveLength(6);
    });
  });

  describe('enum values added on other properties', () => {
    it.each([['items/paymentStatus'], ['refunds/status'], ['status']])(
      'should block a value added to %s',
      (property) => {
        // Given
        const changes = [enumAddedOn(property)];

        // When
        const result = runFilter(changes);

        // Then
        expect(result.blocking).toEqual(changes);
        expect(result.ignored).toEqual([]);
      },
    );

    it.each([['details/error/code'], ['error/codes']])(
      'should block a value added to %s, which only looks like error/code',
      (property) => {
        // Given
        const changes = [enumAddedOn(property)];

        // When
        const result = runFilter(changes);

        // Then
        expect(result.blocking).toEqual(changes);
        expect(result.ignored).toEqual([]);
      },
    );
  });

  describe('other breaking changes on error/code', () => {
    it('should block a different error id on error/code', () => {
      // Given
      const changes = [
        change({
          id: 'response-property-became-not-enum',
          text: 'the `error/code` response property for the response status `409` is no longer an enum',
        }),
      ];

      // When
      const result = runFilter(changes);

      // Then
      expect(result.blocking).toEqual(changes);
      expect(result.ignored).toEqual([]);
    });
  });

  describe('non-error levels', () => {
    it.each([[2], [1]])('should drop a level %i entry from both lists', (level) => {
      // Given
      const changes = [
        change({ level }),
        change({ level, id: 'response-optional-property-removed', text: 'removed `foo`' }),
      ];

      // When
      const result = runFilter(changes);

      // Then
      expect(result).toEqual({ ignored: [], blocking: [] });
    });
  });

  describe('empty and mixed input', () => {
    it('should return two empty lists for an empty array', () => {
      // Given / When
      const result = runFilter([]);

      // Then
      expect(result).toEqual({ ignored: [], blocking: [] });
    });

    it('should split a mixed input and keep each entry unchanged', () => {
      // Given
      const ignoredOne = errorCodeAdded(
        'IDEMPOTENCY_IN_PROGRESS',
        '409',
        'POST',
        'shipOrder',
        '/accounts/{id}/orders/{orderId}/shipping',
      );
      const ignoredTwo = errorCodeAdded(
        'IDEMPOTENCY_KEY_REUSED',
        '422',
        'PATCH',
        'updateListing',
        '/accounts/{id}/listings/{itemId}',
      );
      const blockingOne = enumAddedOn('refunds/status');
      const blockingTwo = change({
        id: 'response-property-became-not-enum',
        text: 'the `error/code` response property for the response status `409` is no longer an enum',
      });
      const warning = change({ level: 2, id: 'some-warning', text: 'warn' });
      const info = change({ level: 1, id: 'some-info', text: 'info' });

      // When
      const result = runFilter([blockingOne, ignoredOne, warning, blockingTwo, info, ignoredTwo]);

      // Then
      expect(result.ignored).toEqual([ignoredOne, ignoredTwo]);
      expect(result.blocking).toEqual([blockingOne, blockingTwo]);
    });
  });

  describe('input that is not an array of changes', () => {
    it.each([
      ['an empty object', '{}'],
      ['an object wrapping the changes', '{"changes":[]}'],
      ['null', 'null'],
      ['a string', '"[]"'],
    ])('should exit non-zero for %s', (_name, input) => {
      // Given / When
      const run = () =>
        execFileSync('jq', ['-f', FILTER], { input, encoding: 'utf8', stdio: 'pipe' });

      // Then
      expect(run).toThrow();
    });
  });
});
