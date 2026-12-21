const XML_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

// A CDATA section (kept literal), or an entity: the five XML ones, or a numeric reference
// up to U+10FFFF (larger ones are left as is: String.fromCodePoint would throw).
const XML_TEXT_TOKEN =
  /<!\[CDATA\[([\s\S]*?)\]\]>|&(?:(lt|gt|amp|quot|apos)|#0*(\d{1,6}|10\d{5}|110\d{4}|111[0-3]\d{3}|11140\d{2}|111410\d|11141[01])|#x0*(10[0-9a-fA-F]{4}|[0-9a-fA-F]{1,5}));/g;

/** Raw XML text decoded once, in one linear pass: entities expanded, CDATA envelopes removed. */
const decodeXml = (raw: string): string =>
  raw.replace(
    XML_TEXT_TOKEN,
    (_match, cdata?: string, name?: string, decimal?: string, hex?: string) =>
      cdata ??
      (name === undefined
        ? String.fromCodePoint(
            decimal === undefined ? Number.parseInt(`${hex}`, 16) : Number(decimal),
          )
        : XML_ENTITIES[name]),
  );

/** A raw text node (a parser stop node) decoded; '' and absent → null. */
export const decodeXmlText = (raw: string | undefined): string | null =>
  decodeXml(raw ?? '') || null;

/**
 * Every string of a document parsed without entity expansion, decoded once, except the
 * `rawKey` nodes (stop nodes, decoded by their reader).
 */
export const decodeXmlStrings = <T>(parsed: T, rawKey: string): T =>
  JSON.parse(JSON.stringify(parsed), (key, value: unknown) =>
    typeof value === 'string' && key !== rawKey ? decodeXml(value) : value,
  );
