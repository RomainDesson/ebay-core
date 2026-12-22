const XML_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

const NAMED_ENTITY = /&(lt|gt|amp|quot|apos);/g;

// The five XML entities, or a numeric reference from U+1 to U+10FFFF; any other (NUL, too
// large: String.fromCodePoint would throw) is left as is.
const ENTITY =
  /&(?:(lt|gt|amp|quot|apos)|#0*([1-9]\d{0,5}|10\d{5}|110\d{4}|111[0-3]\d{3}|11140\d{2}|111410\d|11141[01])|#x0*(10[0-9a-fA-F]{4}|[1-9a-fA-F][0-9a-fA-F]{0,4}));/g;

const CDATA_OPEN = '<![CDATA[';
const CDATA_CLOSE = ']]>';

const decodeEntities = (text: string): string =>
  text.replace(ENTITY, (_match, name?: string, decimal?: string, hex?: string) =>
    name === undefined
      ? String.fromCodePoint(
          decimal === undefined ? Number.parseInt(`${hex}`, 16) : Number(decimal),
        )
      : XML_ENTITIES[name],
  );

/**
 * A raw text node (a parser stop node) decoded once, in one linear pass: entities expanded,
 * CDATA envelopes removed and their content kept literal; '' and absent → null.
 */
export const decodeXmlText = (raw: string | undefined): string | null => {
  const text = raw ?? '';
  let decoded = '';
  let from = 0;
  let open = text.indexOf(CDATA_OPEN);
  while (open !== -1) {
    const close = text.indexOf(CDATA_CLOSE, open + CDATA_OPEN.length);
    // Unclosed: the rest is plain text.
    if (close === -1) break;
    decoded += decodeEntities(text.slice(from, open)) + text.slice(open + CDATA_OPEN.length, close);
    from = close + CDATA_CLOSE.length;
    open = text.indexOf(CDATA_OPEN, from);
  }
  return decoded + decodeEntities(text.slice(from)) || null;
};

/**
 * Every string of a document parsed without entity expansion, the five XML entities decoded
 * once (numeric references stay literal, as in the list), except the `rawKey` stop nodes.
 */
// A CDATA outside the stop nodes has its content decoded once: the parser removed its envelope.
export const decodeXmlStrings = <T>(parsed: T, rawKey: string): T =>
  JSON.parse(JSON.stringify(parsed), (key, value: unknown) =>
    typeof value === 'string' && key !== rawKey
      ? value.replace(NAMED_ENTITY, (_match, name: string) => XML_ENTITIES[name])
      : value,
  );
