// @vitest-environment node
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { Route as providersRoute } from './auth-providers';

const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] as const;
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
});

function get() {
  const handlers = providersRoute.options.server!.handlers as unknown as {
    GET: () => Promise<Response>;
  };
  return handlers.GET();
}

describe('auth provider discovery', () => {
  it('hides Google when the credentials are placeholders', async () => {
    process.env.GOOGLE_CLIENT_ID = 'replace-me';
    process.env.GOOGLE_CLIENT_SECRET = 'replace-me';
    const response = await get();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ google: false });
  });

  it('rejects a partial credential pair', async () => {
    process.env.GOOGLE_CLIENT_ID = 'client';
    delete process.env.GOOGLE_CLIENT_SECRET;
    await expect(get()).rejects.toThrow(/together/);
  });

  it('shows Google when both credentials are set', async () => {
    process.env.GOOGLE_CLIENT_ID = 'client';
    process.env.GOOGLE_CLIENT_SECRET = 'secret';
    const response = await get();
    const body = await response.json();
    expect(body).toEqual({ google: true });
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});
