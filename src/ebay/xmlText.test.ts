import { decodeXmlText } from './xmlText';

describe('decodeXmlText', () => {
  describe('unclosed CDATA openings', () => {
    it('should decode a text with 100000 of them in under a second', () => {
      // Given
      const raw = `a${'<![CDATA['.repeat(100_000)}b`;

      // When
      const start = Date.now();
      const decoded = decodeXmlText(raw);

      // Then
      expect(Date.now() - start).toBeLessThan(1000);
      expect(decoded).toBe(raw);
    });
  });
});
