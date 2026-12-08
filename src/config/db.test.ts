import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { client, drizzleMock } = vi.hoisted(() => {
  const client = { end: vi.fn(), query: vi.fn() };
  return {
    client,
    drizzleMock: vi.fn(() => ({ transaction: vi.fn(), select: vi.fn() })),
  };
});

vi.mock('pg', () => ({
  default: {
    Client: class {},
    Pool: vi.fn(function () {
      return client;
    }),
  },
}));

vi.mock('drizzle-orm/node-postgres', () => ({
  drizzle: drizzleMock,
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  Reflect.deleteProperty(globalThis, 'domainPool');
  Reflect.deleteProperty(globalThis, 'domainDb');
  vi.spyOn(process, 'on').mockReturnValue(process);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  process.env.DATABASE_URL = 'postgresql://postgres:password@localhost:5432/timey_db?schema=domain';
});

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'domainPool');
  Reflect.deleteProperty(globalThis, 'domainDb');
  delete process.env.DATABASE_URL;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('server database access', () => {
  it('allows browser imports without constructing a client and rejects query execution', async () => {
    vi.stubGlobal('window', {});
    const { getServerDb, safeQuery } = await import('./db');
    const query = vi.fn();
    expect(drizzleMock).not.toHaveBeenCalled();
    expect(getServerDb).toThrow('Database not available on client side');
    await expect(safeQuery(query)).rejects.toThrow('Database not available on client side');
    expect(query).not.toHaveBeenCalled();
  });

  it('passes the checked server client to the query and returns its result', async () => {
    const { getServerDb, safeQuery } = await import('./db');
    const query = vi.fn(async () => ({ id: 'fixture' }));
    const db = getServerDb();
    await expect(safeQuery(query)).resolves.toEqual({ id: 'fixture' });
    expect(query).toHaveBeenCalledExactlyOnceWith(db);
    expect(drizzleMock).toHaveBeenCalledTimes(1);
  });

  it('reconnects once for each transient error and retries on the replacement client', async () => {
    const { getServerDb, safeQuery } = await import('./db');
    const retryableMessages = [
      'Timed out',
      'Connection pool unavailable',
      'connection terminated unexpectedly',
      'ECONNREFUSED',
      'Cannot connect to server',
    ];
    for (const message of retryableMessages) {
      const previous = getServerDb();
      const query = vi.fn().mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce('ok');
      await expect(safeQuery(query), message).resolves.toBe('ok');
      expect(getServerDb(), message).not.toBe(previous);
      expect(query.mock.calls, message).toEqual([[previous], [getServerDb()]]);
    }
    expect(client.end).toHaveBeenCalledTimes(retryableMessages.length);
    expect(drizzleMock).toHaveBeenCalledTimes(retryableMessages.length + 1);
  });

  it('propagates the second failure without retrying again', async () => {
    const { safeQuery } = await import('./db');
    const error = new Error('Timed out');
    const query = vi.fn().mockRejectedValue(error);
    await expect(safeQuery(query)).rejects.toBe(error);
    expect(query).toHaveBeenCalledTimes(2);
    expect(drizzleMock).toHaveBeenCalledTimes(2);
  });

  it('does not reconnect for unrelated errors', async () => {
    const { safeQuery } = await import('./db');
    for (const error of [new Error('Invalid query'), 'Timed out']) {
      const query = vi.fn().mockRejectedValue(error);
      await expect(safeQuery(query)).rejects.toBe(error);
      expect(query).toHaveBeenCalledTimes(1);
    }
    expect(client.end).not.toHaveBeenCalled();
  });
});
