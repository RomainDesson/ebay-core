export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Replaces every local `$ref` ("#/a/b") of `node` by its target in `root`, recursively; drops root `$defs`. */
export const deref = (root: unknown, node: unknown): unknown => {
  if (Array.isArray(node)) return node.map((item) => deref(root, item));
  if (node === null || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  if (typeof record.$ref === 'string' && record.$ref.startsWith('#/')) {
    const target = record.$ref
      .slice(2)
      .split('/')
      .reduce<unknown>(
        (current, key) =>
          (current as Record<string, unknown> | undefined)?.[
            key.replace(/~1/g, '/').replace(/~0/g, '~')
          ],
        root,
      );
    const { $ref: _ref, ...siblings } = record;
    return { ...(deref(root, target) as object), ...(deref(root, siblings) as object) };
  }
  return Object.fromEntries(
    Object.entries(record)
      .filter(([key]) => key !== '$defs')
      .map(([key, value]) => [key, deref(root, value)]),
  );
};

/** Safe deep read: `get(doc, 'paths', '/x', 'get')`, undefined when a step is missing. */
export const get = (node: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>(
    (current, key) =>
      current !== null && typeof current === 'object'
        ? (current as Record<string, unknown>)[key]
        : undefined,
    node,
  );
