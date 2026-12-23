import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const output = process.argv[2];
const { base, database } = JSON.parse(readFileSync(join(output, 'browser-target.json'), 'utf8'));
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.match(database, /^postgresql:\/\/fixture@127\.0\.0\.1:\d+\/foundation$/);

function sql(statement) {
  return execFileSync('psql', [database, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-c', statement], {
    encoding: 'utf8',
  }).trim();
}

assert.equal(realpathSync(sql('SHOW data_directory')), realpathSync(join(output, 'pgdata')));
const require = createRequire(import.meta.url);
const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
const browser = await chromium.launch({ executablePath: chromium.executablePath() });
try {
  const page = await browser.newPage();
  const initial = await page.goto(base + '/api/session');
  assert.equal(initial.status(), 401);
  const result = await checkSession(page);
  writeFileSync(
    join(output, 'saved-auth.json'),
    JSON.stringify(
      { browser: browser.version(), database: 'loopback, verified fixture data_directory', ...result },
      null,
      2
    ) + '\n'
  );
} finally {
  await browser.close();
}

async function request(page, path, body, expected = 200) {
  const result = await page.evaluate(
    async ({ path, body }) => {
      const response = await fetch(
        path,
        body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}
      );
      const data = response.ok ? await response.json() : null;
      return { status: response.status, data };
    },
    { path, body }
  );
  assert.equal(result.status, expected, path);
  return { status: result.status, userId: result.data?.userId ?? result.data?.user?.id };
}

async function sessionCookie(context) {
  const cookie = (await context.cookies(base)).find(({ name }) => name === 'better-auth.session_token');
  assert.ok(cookie, 'Missing browser session cookie');
  return cookie;
}

async function checkSession(page) {
  const context = page.context();
  const { userId } = await request(page, '/api/auth/sign-up/email', {
    username: 'savedfixture',
    name: 'Saved fixture',
    email: 'savedfixture@example.test',
    password: 'Disposable-fixture-password-123!',
  });
  assert.ok(userId);
  assert.equal((await request(page, '/api/session')).userId, userId);
  const profileId = sql(
    `SELECT u.id FROM auth."user" u JOIN auth.session s ON s.user_id=u.id JOIN domain."User" d ON d.id=u.id WHERE u.email='savedfixture@example.test'`
  );
  assert.equal(profileId, userId);

  const agedCookie = Math.floor(Date.now() / 1000) + 3600;
  await context.addCookies([{ ...(await sessionCookie(context)), expires: agedCookie }]);
  assert.equal((await sessionCookie(context)).expires, agedCookie);
  const owner = 'user_id=(SELECT id FROM auth."user" WHERE email=\'savedfixture@example.test\')';
  const agedExpiry = Number(
    sql(
      `UPDATE auth.session SET expires_at=to_timestamp(${agedCookie}) AT TIME ZONE 'UTC' WHERE ${owner} RETURNING extract(epoch FROM expires_at)`
    )
  );
  assert.equal(agedExpiry, agedCookie);
  assert.equal((await request(page, '/api/auth/get-session')).userId, userId);
  const renewed = await sessionCookie(context);
  assert.ok(renewed.expires > agedCookie);
  const renewedExpiry = Number(sql(`SELECT extract(epoch FROM expires_at) FROM auth.session WHERE ${owner}`));
  assert.ok(renewedExpiry > agedExpiry);
  assert.equal((await request(page, '/api/session')).userId, userId);

  await request(page, '/api/auth/sign-out', {});
  const remaining = sql(`SELECT count(*) FROM auth.session WHERE ${owner}`);
  assert.equal(remaining, '0');
  await context.addCookies([renewed]);
  assert.ok((await sessionCookie(context)).value === renewed.value);
  const stale = await request(page, '/api/session', undefined, 401);
  return {
    userId,
    profileId,
    cookieExpiry: [agedCookie, renewed.expires],
    databaseExpiry: [agedExpiry, renewedExpiry],
    remainingSessions: Number(remaining),
    replayStatus: stale.status,
  };
}
