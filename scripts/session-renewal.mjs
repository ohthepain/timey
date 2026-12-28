import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const application = '/api/session';
const direct = '/api/auth/get-session';

function cookieMetadata(header) {
  const [pair, ...attributes] = header.split(/;\s*/);
  assert.ok(pair.startsWith('better-auth.session_token='));
  const flags = new Map(attributes.map((part) => part.toLowerCase().split('=')));
  return {
    name: 'session',
    maxAge: Number(flags.get('max-age')),
    expires: flags.has('expires') ? Date.parse(flags.get('expires')) / 1000 : null,
    httpOnly: flags.has('httponly'),
    secure: flags.has('secure'),
    sameSite: flags.get('samesite'),
    rootPath: flags.get('path') === '/',
  };
}

async function readSession({ context, userId }, path) {
  const response = await context.request.get(path);
  assert.equal(response.status(), 200);
  const body = await response.json();
  if (path === application) {
    assert.equal(response.headers()['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(body), ['userId']);
    assert.equal(body.userId, userId);
  } else {
    assert.equal(body.user.id, userId);
  }
  return response
    .headersArray()
    .filter(({ name }) => name.toLowerCase() === 'set-cookie')
    .map(({ value }) => cookieMetadata(value));
}

export async function requestPair(session, order) {
  const poll = () => readSession(session, application);
  const auth = () => readSession(session, direct);
  if (order === 'application') return { application: await poll(), direct: await auth() };
  if (order === 'direct') return { direct: await auth(), application: await poll() };
  const [a, b] = await Promise.all([poll(), auth()]);
  return { application: a, direct: b };
}

export function checkRenewal(result, order, remembered) {
  const { beforeCookieExpiry, afterCookieExpiry, beforeDatabaseExpiry, afterDatabaseExpiry, headers } = result;
  if (!remembered) {
    assert.equal(beforeCookieExpiry, -1);
    assert.equal(afterCookieExpiry, -1);
    assert.equal(afterDatabaseExpiry, beforeDatabaseExpiry);
    assert.deepEqual(headers, { application: [], direct: [] });
    return;
  }
  assert.ok(afterDatabaseExpiry > beforeDatabaseExpiry);
  assert.ok(afterCookieExpiry > beforeCookieExpiry);
  assert.ok(Math.abs(afterCookieExpiry - afterDatabaseExpiry) <= 2);
  const cookies = [...headers.application, ...headers.direct];
  assert.ok(cookies.length >= 1);
  if (order !== 'concurrent') {
    assert.equal(headers[order].length, 1);
    assert.equal(cookies.length, 1);
  }
  for (const cookie of cookies) {
    assert.deepEqual(cookie, {
      name: 'session',
      maxAge: 604800,
      expires: null,
      httpOnly: true,
      secure: false,
      sameSite: 'lax',
      rootPath: true,
    });
  }
}

export async function pastExpiry({ context, userId }, expiry, base) {
  await sleep(expiry * 1000 + 250 - Date.now());
  const page = await context.newPage();
  try {
    const response = await page.goto(base + application);
    assert.equal(response.status(), 200);
    assert.equal((await response.json()).userId, userId);
    return response.status();
  } finally {
    await page.close();
  }
}
