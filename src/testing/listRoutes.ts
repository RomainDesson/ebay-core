import type { Express } from 'express';

type Layer = {
  route?: { path: unknown; methods: Record<string, boolean> };
  name: string;
  regexp: RegExp & { fast_slash?: boolean };
  keys?: { name: string | number }[];
  handle: { stack?: Layer[] };
};

export type ListedRoute = { method: string; path: string };

const PARAM_GROUP = /\(\?:\\\/\(\[\^\/\]\+\?\)\)/g;
const MOUNT_END = /\\\/\?\(\?=\\\/\|\$\)$/;

// Express 4 keeps a mount path only as a regexp: "^\/accounts\/(?:([^\/]+?))\/x\/?(?=\/|$)".
const mountPath = (layer: Layer): string => {
  if (layer.regexp.fast_slash === true) return '';
  const keys = layer.keys ?? [];
  let index = 0;
  return layer.regexp.source
    .slice(1)
    .replace(MOUNT_END, '')
    .replace(PARAM_GROUP, () => `/:${keys[index++]?.name}`)
    .replace(/\\\//g, '/');
};

/** Lists the (method, path) of every method route of the app, walking nested routers; `:param` kept. */
export const listRoutes = (app: Express): ListedRoute[] => {
  const walk = (stack: Layer[], prefix: string): ListedRoute[] =>
    stack.flatMap((layer): ListedRoute[] => {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        return paths.flatMap((path) =>
          Object.keys(layer.route?.methods ?? {}).map((method) => ({
            method: method.toUpperCase(),
            path: `${prefix}${String(path)}`,
          })),
        );
      }
      if (layer.name === 'router' && layer.handle.stack) {
        return walk(layer.handle.stack, `${prefix}${mountPath(layer)}`);
      }
      return [];
    });
  const router = (app as unknown as { _router: { stack: Layer[] } })._router;
  return walk(router.stack, '');
};
