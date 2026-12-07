import Ajv2020 from 'ajv/dist/2020';
import type { ZodType } from 'zod';
import {
  endListingSchema,
  MAX_QUANTITY,
  updateListingSchema,
} from '../../services/listingService/schemas';
import { shipOrderSchema } from '../../services/orderService/schemas';
import { deref, get } from '../../testing/jsonSchema';
import { buildOpenApiDocument } from '.';

// strict: false lets the `x-*` keywords pass; validateFormats: false ignores the formats ajv does
// not know (no ajv-formats): the verdicts must then come from native keywords (type, pattern, minimum, enum...).
const ajv = new Ajv2020({ strict: false, validateFormats: false });
const doc = buildOpenApiDocument();

const bodyValidator = (method: string, route: string) => {
  const schema = deref(
    doc,
    get(doc, 'paths', route, method, 'requestBody', 'content', 'application/json', 'schema'),
  );
  return ajv.compile(schema as object);
};

type Case = [label: string, value: unknown, valid: boolean];

/** zod and the generated JSON Schema must give the same verdict, and the expected one. */
const expectParity = (zodSchema: ZodType, validate: (value: unknown) => boolean, cases: Case[]) => {
  for (const [label, value, valid] of cases) {
    const zodVerdict = zodSchema.safeParse(value).success;
    const jsonVerdict = validate(value);
    expect({ label, zod: zodVerdict, jsonSchema: jsonVerdict }).toEqual({
      label,
      zod: valid,
      jsonSchema: valid,
    });
  }
};

describe('contract parity between zod and the JSON Schema', () => {
  describe('PATCH listing body', () => {
    const validate = bodyValidator('patch', '/accounts/{id}/listings/{itemId}');
    const price = (value: unknown): Case => [
      `price ${JSON.stringify(value)}`,
      { price: value },
      false,
    ];

    it('should agree on the price', () => {
      // Given
      const valid = [
        '0.01',
        '0.1',
        '00.50',
        '01.5',
        '1',
        '999999.99',
        '1000000',
        '1000000.00',
        '0001000000',
      ];
      const invalid = [
        '0',
        '0.00',
        '1000000.01',
        '00',
        '000.00',
        '1.234',
        '-1',
        '1e3',
        '',
        ' 1',
        '.5',
      ];
      const cases: Case[] = [
        ...valid.map((value): Case => [`price ${value}`, { price: value }, true]),
        ...invalid.map((value) => price(value)),
      ];

      // When / Then
      expectParity(updateListingSchema, validate, cases);
    });

    it('should agree on the quantity', () => {
      // Given
      const cases: Case[] = [
        ['0', { quantityAvailable: 0 }, true],
        ['max', { quantityAvailable: MAX_QUANTITY }, true],
        ['max + 1', { quantityAvailable: MAX_QUANTITY + 1 }, false],
        ['-1', { quantityAvailable: -1 }, false],
        ['1.5', { quantityAvailable: 1.5 }, false],
      ];

      // When / Then
      expectParity(updateListingSchema, validate, cases);
    });

    it('should agree on the shape of the body', () => {
      // Given
      const cases: Case[] = [
        ['empty', {}, false],
        ['unknown field', { price: '1', extra: 1 }, false],
        ['both fields', { price: '1', quantityAvailable: 2 }, true],
      ];

      // When / Then
      expectParity(updateListingSchema, validate, cases);
    });
  });

  describe('POST end-of-listing body', () => {
    const validate = bodyValidator('post', '/accounts/{id}/listings/{itemId}/end');

    it('should agree on the reasons and the shape', () => {
      // Given
      const cases: Case[] = [
        ['empty', {}, true],
        ...['NOT_AVAILABLE', 'INCORRECT', 'LOST_OR_BROKEN', 'OTHER_LISTING_ERROR'].map(
          (reason): Case => [reason, { reason }, true],
        ),
        ['unknown reason', { reason: 'BORED' }, false],
        ['unknown field', { extra: 1 }, false],
      ];

      // When / Then
      expectParity(endListingSchema, validate, cases);
    });
  });

  describe('POST shipping body', () => {
    const validate = bodyValidator('post', '/accounts/{id}/orders/{orderId}/shipping');
    const body = (patch: object) => ({ carrier: 'COLISSIMO', trackingNumber: '6A123', ...patch });

    it('should agree on carrier and tracking number', () => {
      // Given
      const cases: Case[] = [
        ['valid', body({}), true],
        ['empty carrier', body({ carrier: '' }), false],
        ['empty tracking number', body({ trackingNumber: '' }), false],
        ['50 chars carrier', body({ carrier: 'A'.repeat(50) }), true],
        ['51 chars carrier', body({ carrier: 'A'.repeat(51) }), false],
        ['50 chars tracking number', body({ trackingNumber: '1'.repeat(50) }), true],
        ['51 chars tracking number', body({ trackingNumber: '1'.repeat(51) }), false],
        ['bad carrier chars', body({ carrier: 'UPS!' }), false],
        ['space in tracking number', body({ trackingNumber: 'AB 12' }), false],
      ];

      // When / Then
      expectParity(shipOrderSchema, validate, cases);
    });

    it('should agree on missing and unknown fields', () => {
      // Given
      const cases: Case[] = [
        ['no carrier', { trackingNumber: '6A123' }, false],
        ['no tracking number', { carrier: 'COLISSIMO' }, false],
        ['unknown field', body({ extra: 1 }), false],
      ];

      // When / Then
      expectParity(shipOrderSchema, validate, cases);
    });

    it('should agree on shippedAt', () => {
      // Given
      const cases: Case[] = [
        ['UTC date', body({ shippedAt: '2020-01-01T10:00:00Z' }), true],
        ['not a date', body({ shippedAt: 'not-a-date' }), false],
        ['offset', body({ shippedAt: '2020-01-01T10:00:00+02:00' }), false],
      ];

      // When / Then
      expectParity(shipOrderSchema, validate, cases);
    });
  });
});
