import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { runnerImport } from 'vite';

const out = process.argv[2];
const { base, database } = JSON.parse(await readFile(join(out, 'browser-target.json'), 'utf8'));
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.match(database, /^postgresql:\/\/fixture@127\.0\.0\.1:\d+\/foundation$/);
assert.equal(process.env.BETTER_AUTH_URL, base);
assert.equal(process.env.AUTH_DATABASE_URL, database.replace('fixture@', 'auth_owner@'));
process.env.GOOGLE_CLIENT_ID = 'fixture';
process.env.GOOGLE_CLIENT_SECRET = 'fixture';
const { module: runtime } = await runnerImport(resolve('src/server/auth-runtime/auth.ts'));
const auth = runtime.authInstance();
const google = (await auth.$context).socialProviders.find((provider) => provider.id === 'google');
const db = new pg.Client({ connectionString: database });

function post(body) {
  return {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
  };
}

function cookie(response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
}

async function profile(response) {
  const session = await fetch(base + '/api/session', { headers: { cookie: cookie(response) }, redirect: 'error' });
  if (session.status === 401) return null;
  assert.equal(session.status, 200);
  const { userId } = await session.json();
  assert.ok(userId);
  return userId;
}

async function simulatedLogin(email, sub, verified) {
  google.validateAuthorizationCode = async () => ({ accessToken: 'fixture' });
  google.getUserInfo = async () => ({
    user: { id: sub, name: 'Google fixture', email, emailVerified: verified },
    data: { sub, email, email_verified: verified },
  });
  const start = await auth.handler(
    new Request(
      base + '/api/auth/sign-in/social',
      post({ provider: 'google', callbackURL: base + '/', disableRedirect: true })
    )
  );
  assert.equal(start.status, 200);
  const state = new URL((await start.json()).url).searchParams.get('state');
  assert.ok(state);
  const callback = await auth.handler(
    new Request(base + '/api/auth/callback/google?' + new URLSearchParams({ state, code: 'fixture' }), {
      headers: { cookie: cookie(start) },
    })
  );
  assert.equal(callback.status, 302);
  const error = new URL(callback.headers.get('location'), base).searchParams.get('error');
  if (error) {
    assert.ok(['account_not_linked', 'email_not_verified'].includes(error));
    return null;
  }
  const owner = await profile(callback);
  assert.ok(owner);
  return owner;
}

async function scenario(localVerified, googleVerified) {
  const username = 'link' + Number(localVerified) + Number(googleVerified);
  const email = username + '@example.test';
  const password = crypto.randomUUID();
  const signup = await fetch(base + '/api/auth/sign-up/email', post({ username, name: username, email, password }));
  assert.equal(signup.status, 200);
  const original = (await signup.json()).user.id;
  assert.equal(await profile(signup), original);
  const setup = await db.query('UPDATE auth."user" SET email_verified=$1 WHERE id=$2', [localVerified, original]);
  assert.equal(setup.rowCount, 1);
  const owner = await simulatedLogin(email, username, googleVerified);
  const {
    rows: [record],
  } = await db.query(
    `SELECT email_verified, EXISTS (
        SELECT FROM auth.account WHERE provider_id='google' AND account_id=$1 AND user_id=$2
      ) AS linked FROM auth."user" WHERE id=$2`,
    [username, original]
  );
  const priorSessionAccepted = (await profile(signup)) === original;
  const login = await fetch(base + '/api/auth/sign-in/email', post({ email, password }));
  assert.ok([200, 401].includes(login.status));
  return {
    localVerified,
    googleVerified,
    googleAccepted: owner !== null,
    profileOwnedByOriginal: owner === original,
    linkedToOriginal: record.linked,
    verifiedAfter: record.email_verified,
    priorPasswordAccepted: (await profile(login)) === original,
    priorSessionAccepted,
    repeatGoogleAccepted: (await simulatedLogin(email, username, googleVerified)) === original,
  };
}

await db.connect();
try {
  const { rows } = await db.query('SHOW data_directory');
  assert.equal(await realpath(rows[0].data_directory), await realpath(join(out, 'pgdata')));
  const results = [];
  for (const local of [false, true]) {
    for (const verified of [false, true]) results.push(await scenario(local, verified));
  }
  await writeFile(join(out, 'linking.json'), JSON.stringify(results));
} finally {
  await db.end();
}
