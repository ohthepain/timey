import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { checkRenewal, requestPair, pastExpiry } from './session-renewal.mjs';
import pg from 'pg';

const out = process.argv[2];
const { base, database } = JSON.parse(readFileSync(join(out, 'browser-target.json'), 'utf8'));
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.match(database, /^postgresql:\/\/fixture@127\.0\.0\.1:\d+\/foundation$/);
const db = new pg.Client({ connectionString: database });
const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const sessionPath = '/api/session';
const directPath = '/api/auth/get-session';

async function post(context, route, data = {}) {
  const response = await context.request.post('/api/auth/' + route, { data });
  assert.equal(response.status(), 200, route);
  return response.status();
}

async function login(context, credentials) {
  await context.clearCookies();
  await post(context, 'sign-in/email', credentials);
  const response = await context.request.get(directPath);
  const { session, user } = await response.json();
  assert.ok(session.id);
  return { context, id: session.id, userId: user.id };
}

function sessionCookie(cookies) {
  return cookies.find(({ name }) => name.endsWith('.session_token'));
}

async function snapshot({ context, id }) {
  const cookies = await context.cookies(base);
  const cookie = sessionCookie(cookies);
  const { rows } = await db.query(
    'SELECT floor(extract(epoch FROM expires_at)) AS expiry FROM auth.session WHERE id=$1',
    [id]
  );
  return {
    cookieExpiry: cookie ? Math.floor(cookie.expires) : null,
    databaseExpiry: rows.length ? Number(rows[0].expiry) : null,
    cookies,
  };
}

async function observe(session, before, status) {
  const after = await snapshot(session);
  const cookie = before.cookies.map(({ name, value }) => name + '=' + value).join('; ');
  const replay = await fetch(base + sessionPath, { headers: { cookie }, redirect: 'error' });
  assert.ok([200, 401].includes(replay.status));
  return {
    beforeCookieExpiry: before.cookieExpiry,
    afterCookieExpiry: after.cookieExpiry,
    beforeDatabaseExpiry: before.databaseExpiry,
    afterDatabaseExpiry: after.databaseExpiry,
    status,
    replayStatus: replay.status,
  };
}

async function ageSession(session, remembered) {
  const { context, id } = session;
  const expiry = Math.floor(Date.now() / 1000) + (remembered ? 5 : 3600);
  await db.query("UPDATE auth.session SET expires_at=to_timestamp($2) AT TIME ZONE 'UTC' WHERE id=$1", [id, expiry]);
  const cookie = sessionCookie(await context.cookies(base));
  if (remembered) {
    assert.ok(cookie.expires > expiry);
    await context.addCookies([{ ...cookie, expires: expiry }]);
  }
  const before = await snapshot(session);
  assert.equal(before.cookieExpiry, remembered ? expiry : -1);
  assert.equal(before.databaseExpiry, expiry);
  return before;
}

async function renewal(session, order, remembered) {
  const before = await ageSession(session, remembered);
  const headers = await requestPair(session, order);
  const result = { ...(await observe(session, before, 200)), headers };
  checkRenewal(result, order, remembered);
  if (remembered) result.pastExpiryStatus = await pastExpiry(session, before.cookieExpiry, base);
  return result;
}

async function both(first, second, action) {
  assert.notEqual(first.id, second.id);
  const snapshots = await Promise.all([snapshot(first), snapshot(second)]);
  const status = await action();
  return Promise.all([observe(first, snapshots[0], status), observe(second, snapshots[1], status)]);
}

async function reset(context, email, newPassword) {
  await post(context, 'request-password-reset', { email, redirectTo: base + '/auth/reset-password' });
  const { rows } = await db.query(
    `SELECT identifier FROM auth.verification WHERE value=(SELECT id FROM auth."user" WHERE email=$1)
     AND identifier LIKE 'reset-password:%'`,
    [email]
  );
  assert.equal(rows.length, 1);
  return post(context, 'reset-password', { token: rows[0].identifier.split(':')[1], newPassword });
}

async function failedDeletion(session) {
  const before = await snapshot(session);
  await db.query(`CREATE FUNCTION auth.fail_logout() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN RAISE EXCEPTION 'fixture session deletion failure'; END $$;
     CREATE TRIGGER fail_logout BEFORE DELETE ON auth.session FOR EACH ROW EXECUTE FUNCTION auth.fail_logout()`);
  try {
    const status = await post(session.context, 'sign-out');
    return await observe(session, before, status);
  } finally {
    await db.query('DROP TRIGGER fail_logout ON auth.session; DROP FUNCTION auth.fail_logout()');
  }
}

async function exercise(browser, rememberMe) {
  const options = { baseURL: base, extraHTTPHeaders: { Origin: base } };
  const first = await browser.newContext(options);
  const second = await browser.newContext(options);
  const username = rememberMe ? 'persistprobe' : 'temporaryprobe';
  const email = username + '@example.test';
  const credentials = { email, rememberMe, password: crypto.randomUUID() };
  await post(first, 'sign-up/email', { ...credentials, username, name: username });
  await post(first, 'sign-out');
  const a = await login(first, credentials);
  const b = await login(second, credentials);
  const third = await browser.newContext(options);
  const c = await login(third, credentials);
  const [application, direct, concurrent] = await Promise.all([
    renewal(a, 'application', rememberMe),
    renewal(b, 'direct', rememberMe),
    renewal(c, 'concurrent', rememberMe),
  ]);
  await third.close();
  const [logout, independent] = await both(a, b, () => post(first, 'sign-out'));
  const replacement = await login(first, credentials);
  const newPassword = crypto.randomUUID();
  const [resetFirst, resetSecond] = await both(replacement, b, () => reset(first, email, newPassword));
  const deletionFailure = await failedDeletion(await login(first, { ...credentials, password: newPassword }));
  await first.close();
  await second.close();
  return { application, direct, concurrent, logout, independent, resetFirst, resetSecond, deletionFailure };
}

await db.connect();
try {
  const { rows } = await db.query('SHOW data_directory');
  assert.equal(realpathSync(rows[0].data_directory), realpathSync(join(out, 'pgdata')));
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const remembered = await exercise(browser, true);
    const temporary = await exercise(browser, false);
    writeFileSync(join(out, 'sessions.json'), JSON.stringify({ remembered, temporary }));
  } finally {
    await browser.close();
  }
} finally {
  await db.end();
}
