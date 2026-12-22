import request from 'supertest';
import { createApp } from '../src/app';
import { EscrowStore } from '../src/store';
import { rootApiInfo } from '../src/routes/helpers';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);

function normalizePath(path: string): string {
  let p = path.startsWith('/') ? path : `/${path}`;
  p = p.replace(/\/+/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

function joinPath(prefix: string, path: string): string {
  return normalizePath(`${prefix}/${path}`);
}

/**
 * Express compiles a literal router mount path into a regexp such as
 * `^\/api\/v1\/?(?=\/|$)` (or `^\/?(?=\/|$)` for a root mount).
 * Return the literal mount prefix, or null when the mount is parameterized.
 */
function mountPrefix(layer: { regexp?: { source?: string } }): string | null {
  const source = layer.regexp?.source;
  if (typeof source !== 'string' || !source.startsWith('^')) return null;
  const decoded = source.replace(/\\\//g, '/').slice(1).replace(/\/\?\(\?=\/\|\$\)$/, '');
  if (decoded.includes('(') || decoded.includes(':')) return null;
  return normalizePath(decoded === '' ? '/' : decoded);
}

function collectRegisteredRoutes(app: ReturnType<typeof createApp>): string[] {
  const routes: string[] = [];

  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        const route = layer.route;
        const routePaths: string[] = Array.isArray(route.path) ? route.path : [route.path];
        const methods: string[] = Object.keys(route.methods).filter(
          (method) => route.methods[method] && HTTP_METHODS.has(method),
        );
        for (const routePath of routePaths) {
          const fullPath = joinPath(prefix, routePath);
          for (const method of methods) routes.push(`${method.toUpperCase()} ${fullPath}`);
        }
      } else if (layer.name === 'router' || (layer.handle && Array.isArray(layer.handle.stack))) {
        const mount = mountPrefix(layer);
        if (mount !== null) walk(layer.handle.stack, joinPath(prefix, mount));
      }
    }
  };

  walk((app as any)._router.stack, '/');
  return routes;
}

function parseListedRoutes(): Set<string> {
  const listed = new Set<string>();
  for (const entry of rootApiInfo.endpoints) {
    const match = /^([A-Z/]+)\s+(.+?)(?:\s+\([^)]*\))?$/.exec(entry.trim());
    if (!match) throw new Error(`Unparseable endpoint entry: ${entry}`);
    const [, methods, path] = match;
    const normalizedPath = normalizePath(path.trim());
    for (const method of methods.split('/')) listed.add(`${method} ${normalizedPath}`);
  }
  return listed;
}

describe('GET / endpoint index', () => {
  const app = createApp(new EscrowStore());
  const listed = parseListedRoutes();
  const registered = collectRegisteredRoutes(app);

  it('lists every registered route (method and path), including nested routers', () => {
    const missing = registered.filter((route) => !listed.has(route));
    expect(missing).toEqual([]);
  });

  it('includes the routes that were previously missing', () => {
    for (const expected of [
      'POST /api/v1/auth/logout',
      'GET /api/v1/contracts/:id/stream',
      'GET /api/v1/contracts/:id/timeline',
      'POST /api/v1/webhook-subscriptions/:id/deliveries/:deliveryId/redeliver',
      'GET /api/cron/reconcile-parity',
      'POST /api/cron/reconcile-parity',
      'GET /api/cron/deliver-webhooks',
      'POST /api/cron/deliver-webhooks',
    ]) {
      expect(listed.has(expected)).toBe(true);
    }
  });

  it('serves the full list from GET /', async () => {
    const res = await request(app).get('/').expect(200);
    expect(res.body.endpoints).toEqual(rootApiInfo.endpoints);
    expect(res.body.endpoints).toContain('POST /api/v1/auth/logout');
    expect(res.body.endpoints).toContain('GET  /api/v1/contracts/:id/stream');
    expect(res.body.endpoints).toContain('GET  /api/v1/contracts/:id/timeline');
    expect(res.body.endpoints).toContain('POST /api/v1/webhook-subscriptions/:id/deliveries/:deliveryId/redeliver');
    expect(res.body.endpoints).toContain('GET/POST /api/cron/reconcile-parity');
    expect(res.body.endpoints).toContain('GET/POST /api/cron/deliver-webhooks');
  });
});
