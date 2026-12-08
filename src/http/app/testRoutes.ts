import type { Express } from 'express';

// Test-only helper (excluded from build and coverage): lists the routes of an app and builds a URL for each.
export const UUID = '11111111-2222-4333-8444-555555555555';
export const ITEM_ID = '110553212345';
export const VARIATION_SKU = 'SKU-1';
export const ORDER_ID = '27-12345-67890';

type Layer = {
  route?: { path: unknown; methods: Record<string, boolean> };
  name: string;
  regexp: RegExp & { fast_slash?: boolean };
  keys?: { name: string | number }[];
  handle: { stack?: Layer[] };
};

/** `unsupported` is set when no URL can be built for the entry: the test must then fail. */
export type RouteEntry = { method: string; path: string; unsupported?: string };

const PARAM = /:[A-Za-z_]\w*/g;
const PARAM_GROUP = /\(\?:\\\/\(\[\^\/\]\+\?\)\)/g;
const MOUNT_END = /\\\/\?\(\?=\\\/\|\$\)$/;
const PATTERN_CHARS = /[\\^$.*+?()[\]{}|]/;

// Express 4 keeps a mount path only as a regexp: "^\/accounts\/(?:([^\/]+?))\/x\/?(?=\/|$)".
const mountPath = (layer: Layer): string | null => {
  if (layer.regexp.fast_slash === true) return '';
  const { source } = layer.regexp;
  if (!source.startsWith('^') || !MOUNT_END.test(source)) return null;
  const keys = layer.keys ?? [];
  let index = 0;
  const path = source
    .slice(1)
    .replace(MOUNT_END, '')
    .replace(PARAM_GROUP, () => `/:${keys[index++]?.name}`)
    .replace(/\\\//g, '/');
  return PATTERN_CHARS.test(path) ? null : path;
};

const routeEntries = (route: NonNullable<Layer['route']>, prefix: string): RouteEntry[] => {
  const paths = Array.isArray(route.path) ? route.path : [route.path];
  return paths.flatMap((path): RouteEntry[] => {
    if (typeof path !== 'string' || PATTERN_CHARS.test(path.replace(PARAM, ''))) {
      return [{ method: 'ANY', path: String(path), unsupported: 'route path is a pattern' }];
    }
    return Object.keys(route.methods).map((method) => ({
      method: method === '_all' ? 'GET' : method.toUpperCase(),
      path: `${prefix}${path}`,
    }));
  });
};

/**
 * Lists every route of the app: method routes, middlewares mounted on a path (method `USE`)
 * and routers mounted on a path (with `:param`), walking nested routers. What cannot be
 * turned into a URL is listed with `unsupported` instead of being skipped.
 */
export const enumerateRoutes = (app: Express): RouteEntry[] => {
  const walk = (stack: Layer[], prefix: string): RouteEntry[] =>
    stack.flatMap((layer): RouteEntry[] => {
      if (layer.route) return routeEntries(layer.route, prefix);
      const mount = mountPath(layer);
      if (mount === null) {
        return [
          {
            method: 'USE',
            path: `${prefix}${layer.regexp}`,
            unsupported: 'mount path is a regexp or a pattern',
          },
        ];
      }
      if (layer.name === 'mounted_app') {
        return [
          { method: 'USE', path: `${prefix}${mount}/`, unsupported: 'mounted sub-app not walked' },
        ];
      }
      if (layer.name === 'router' && layer.handle.stack) {
        return walk(layer.handle.stack, `${prefix}${mount}`);
      }
      return mount === '' ? [] : [{ method: 'USE', path: `${prefix}${mount}` }];
    });
  const router = (app as unknown as { _router: { stack: Layer[] } })._router;
  return walk(router.stack, '');
};

export const describeRoute = ({ method, path }: RouteEntry) => `${method} ${path}`;

/** URL to call for an entry (`:param` replaced by a UUID, `:itemId` by a numeric id); throws when there is none. */
export const urlFor = (entry: RouteEntry): string => {
  if (entry.unsupported) {
    throw new Error(
      `Cannot build a URL for "${describeRoute(entry)}" (${entry.unsupported}): the leak test cannot reach it`,
    );
  }
  return entry.path
    .replace(':itemId', ITEM_ID)
    .replace(':orderId', ORDER_ID)
    .replace(':sku', VARIATION_SKU)
    .replace(PARAM, UUID);
};
