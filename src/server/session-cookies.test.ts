import { createServerEntry, getResponseHeaders } from '@tanstack/react-start/server';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { Route as factoryStatus } from '../routes/api/factory-status';
import { Route as session } from '../routes/api/session';

const getSession = vi.hoisted(() => vi.fn());
vi.mock('./auth-runtime/auth', () => ({ authInstance: () => ({ api: { getSession } }) }));
vi.mock('~/config/db', () => ({
  getServerDb() {
    throw new Error('Profile unavailable');
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  ['/api/session', session, 503],
  ['/api/factory-status', factoryStatus, 200],
] as const)('preserves separate session cookies on %s', async (path, route, status) => {
  vi.stubEnv('TIMEY_FACTORY_ADMIN_IDS', 'admin');
  const cookies = [
    'session=; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax',
    'stale=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly',
  ];
  const headers = new Headers({ 'Cache-Control': 'public' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  const response = { user: { id: 'other' } };
  getSession.mockImplementation(({ returnHeaders }) => (returnHeaders ? { headers, response } : response));
  const handlers = route.options.server!.handlers as unknown as {
    GET: (ctx: { request: Request }) => Promise<Response>;
  };
  let forwarded: string[] = [];
  const server = createServerEntry({
    async fetch(request) {
      const result = await handlers.GET({ request });
      forwarded = getResponseHeaders().getSetCookie();
      return result;
    },
  });
  const result = await server.fetch(new Request('http://localhost' + path));
  expect(result.status).toBe(status);
  expect(result.headers.get('Cache-Control')).toBe('no-store');
  expect(forwarded).toEqual(cookies);
});
