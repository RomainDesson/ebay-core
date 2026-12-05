type AssertDisposableDatabase = (
  databaseUrl: string | undefined,
  allowWipe: string | undefined,
) => void;

const { assertDisposableDatabase } = require('../../scripts/lib/disposableDatabase.cjs') as {
  assertDisposableDatabase: AssertDisposableDatabase;
};

const DEV_URL = 'postgresql://ebay:ebay@localhost:5432/ebay_core';

describe('assertDisposableDatabase', () => {
  describe('refused databases', () => {
    it('should refuse the dev database even with the wipe flag', () => {
      // Given
      const url = DEV_URL;

      // When
      const check = () => assertDisposableDatabase(url, '1');

      // Then
      expect(check).toThrow(Error);
    });

    it.each([
      ['ebay_core_test', 'postgresql://ebay:ebay@localhost:5432/ebay_core_test'],
      ['x_ci', 'postgresql://ebay:ebay@localhost:5432/x_ci'],
    ])('should refuse the disposable name %s without the wipe flag', (_name, url) => {
      // Given / When
      const check = () => assertDisposableDatabase(url, undefined);

      // Then
      expect(check).toThrow(Error);
    });

    it.each([['true'], [''], ['0'], ['yes']])(
      'should refuse the wipe flag %j even on a disposable name',
      (flag) => {
        // Given
        const url = 'postgresql://ebay:ebay@localhost:5432/ebay_core_test';

        // When
        const check = () => assertDisposableDatabase(url, flag);

        // Then
        expect(check).toThrow(Error);
      },
    );

    it.each([[undefined], [''], ['not a url'], ['postgresql://']])(
      'should refuse the unusable url %j',
      (url) => {
        // Given / When
        const check = () => assertDisposableDatabase(url, '1');

        // Then
        expect(check).toThrow(Error);
      },
    );
  });

  describe('accepted databases', () => {
    it.each([
      ['_test name', 'postgresql://ebay:ebay@localhost:5432/ebay_core_test'],
      ['_ci name', 'postgresql://ebay:ebay@localhost:5432/ebay_ci'],
      ['query string', 'postgresql://ebay:ebay@localhost:5432/ebay_core_test?schema=public'],
    ])('should accept a %s with the wipe flag', (_label, url) => {
      // Given / When
      const check = () => assertDisposableDatabase(url, '1');

      // Then
      expect(check).not.toThrow();
    });
  });

  describe('error message', () => {
    it('should say what is required and never leak the url parts', () => {
      // Given
      const url = 'postgresql://someuser:s3cretPass@db.internal.example:6543/prod_data';

      // When
      const check = () => assertDisposableDatabase(url, '1');

      // Then
      expect(check).toThrow(/_test/);
      expect(check).toThrow(/_ci/);
      expect(check).toThrow(/INTEGRATION_ALLOW_WIPE=1/);
      for (const secret of ['s3cretPass', 'someuser', 'db.internal.example', 'prod_data', '6543']) {
        expect(check).not.toThrow(secret);
      }
    });

    it('should not leak the url when the wipe flag is missing', () => {
      // Given
      const url = 'postgresql://someuser:s3cretPass@db.internal.example:6543/app_test';

      // When
      const check = () => assertDisposableDatabase(url, undefined);

      // Then
      expect(check).toThrow(/INTEGRATION_ALLOW_WIPE=1/);
      for (const secret of ['s3cretPass', 'someuser', 'db.internal.example', 'app_test']) {
        expect(check).not.toThrow(secret);
      }
    });

    it('should not leak an unparsable url', () => {
      // Given
      const url = 'garbage-s3cretPass';

      // When
      const check = () => assertDisposableDatabase(url, '1');

      // Then
      expect(check).toThrow(Error);
      expect(check).not.toThrow('s3cretPass');
    });
  });
});
