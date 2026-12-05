import { z } from 'zod';
import { AppError } from '../errors';
import { accountIdSchema, parseAccountId, parseId, parseWith } from '.';

const ACCOUNT_ID = '11111111-2222-4333-8444-555555555555';

const thrownBy = (call: () => unknown): AppError => {
  try {
    call();
  } catch (error) {
    return error as AppError;
  }
  throw new Error('expected the call to throw');
};

describe('validation', () => {
  describe('parseAccountId', () => {
    it('should return a valid UUID unchanged', () => {
      // Given
      // When
      const id = parseAccountId(ACCOUNT_ID);

      // Then
      expect(id).toBe(ACCOUNT_ID);
      expect(accountIdSchema.safeParse(ACCOUNT_ID).success).toBe(true);
    });

    it.each([
      ['not a UUID', 'not-a-uuid'],
      ['empty', ''],
      ['a UUID with trailing text', `${ACCOUNT_ID}x`],
      [
        'an all-a pseudo UUID (invalid version and variant)',
        'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      ],
    ])('should throw NOT_FOUND for an id that is %s', (_label, id) => {
      // Given
      // When
      const error = thrownBy(() => parseAccountId(id));

      // Then
      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('NOT_FOUND');
      expect(error.message).toBe('Account not found');
    });
  });

  describe('parseId', () => {
    const digits = z.string().regex(/^\d+$/);

    it('should return a valid id unchanged', () => {
      // Given
      // When
      const id = parseId(digits, '12345', 'Listing not found');

      // Then
      expect(id).toBe('12345');
    });

    it('should throw NOT_FOUND with the given message for a malformed id', () => {
      // Given
      // When
      const error = thrownBy(() => parseId(digits, 'abc', 'Listing not found'));

      // Then
      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('NOT_FOUND');
      expect(error.message).toBe('Listing not found');
    });
  });

  describe('parseWith', () => {
    const schema = z.object({ label: z.string().min(1), nested: z.object({ n: z.number() }) });

    it('should return the parsed data when the input is valid', () => {
      // Given
      const input = { label: 'Shop', nested: { n: 1 } };

      // When
      const result = parseWith(schema, input, 'bad input');

      // Then
      expect(result).toEqual(input);
    });

    it('should return transformed data, not the raw input', () => {
      // Given
      const trimmed = z.string().trim();

      // When
      const result = parseWith(trimmed, '  a  ', 'bad input');

      // Then
      expect(result).toBe('a');
    });

    it('should throw VALIDATION_ERROR with the given message and dot-joined issue paths', () => {
      // Given
      const input = { label: '', nested: { n: 'x' } };

      // When
      const error = thrownBy(() => parseWith(schema, input, 'bad input'));

      // Then
      expect(error).toBeInstanceOf(AppError);
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.message).toBe('bad input');
      expect(error.details).toEqual({
        issues: [
          { path: 'label', message: expect.any(String) },
          { path: 'nested.n', message: expect.any(String) },
        ],
      });
    });

    it('should use an empty path for a root issue', () => {
      // Given
      // When
      const error = thrownBy(() => parseWith(z.string(), 42, 'bad input'));

      // Then
      expect(error.details).toEqual({ issues: [{ path: '', message: expect.any(String) }] });
    });
  });
});
