import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';

const origin = 'https://timey.test';
const secret = () => randomBytes(32).toString('base64url');
const legacy = secret();
const client = secret();
const clientSecret = secret();
const password = secret();
const email = 'linked@example.test';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
let db;
vi.mock('@better-auth/drizzle-adapter', () => ({ drizzleAdapter: () => memoryAdapter(db) }));
let resetToken;
let profiles;
vi.mock('./mail', () => ({
  passwordResetDelivery:
    () =>
    async ({ token }) => {
      resetToken = token;
    },
}));
vi.mock('@tanstack/react-start/server', () => ({ appendResponseHeader: vi.fn(), getRequest: vi.fn() }));
vi.mock('../../config/db', () => ({
  getServerDb: () => ({
    insert: () => ({
      values: (profile) => ({
        onConflictDoNothing: () => ({
          returning: () => {
            if (!profiles.has(profile.id)) profiles.set(profile.id, profile);
            return [profiles.get(profile.id)];
          },
        }),
      }),
    }),
  }),
}));

beforeEach(() => {
  profiles = new Map();
  resetToken = undefined;
  db = { user: [], session: [], account: [], verification: [] };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function start(versions, key = legacy, google = true) {
  vi.resetModules();
  vi.stubEnv('AUTH_DATABASE_URL', 'postgres://unused.invalid/test');
  vi.stubEnv('BETTER_AUTH_URL', origin);
  vi.stubEnv('BETTER_AUTH_SECRET', key);
  vi.stubEnv('BETTER_AUTH_SECRETS', versions);
  vi.stubEnv('GOOGLE_CLIENT_ID', google ? client : undefined);
  vi.stubEnv('GOOGLE_CLIENT_SECRET', google ? clientSecret : undefined);
  const { authInstance } = await import('./auth');
  return authInstance();
}

function idToken(address, nonce, verified) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'https://accounts.google.com',
    aud: client,
    iat: now,
    exp: now + 600,
    nonce,
    sub: 'google-' + address,
    name: 'Example',
    email: address,
    email_verified: verified,
  };
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = encode({ alg: 'RS256', kid: 'fixture' }) + '.' + encode(claims);
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
}

function cookies(response) {
  return {
    cookie: response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; '),
  };
}

async function checkStored(auth, issued, userId) {
  const row = db.account.find((a) => a.providerId === 'google' && a.userId === userId);
  const key = (await auth.$context).secretConfig;
  for (const field of ['accessToken', 'refreshToken']) {
    expect(Boolean(row[field]) && row[field] !== issued[field]).toBe(true);
    const plain = await symmetricDecrypt({ key, data: row[field] });
    expect(plain === issued[field]).toBe(true);
  }
  expect(Boolean(issued.idToken) && row.idToken === issued.idToken).toBe(true);
  return row.id;
}

async function googleCallback(auth, address, verified) {
  const begin = await auth.api.signInSocial({
    body: { provider: 'google', callbackURL: origin + '/' },
    asResponse: true,
  });
  const params = new URL((await begin.json()).url).searchParams;
  const state = params.get('state');
  expect(Boolean(state)).toBe(true);
  expect(db.verification.length).toBe(1);
  expect(db.verification[0].identifier.includes(state)).toBe(false);
  const issued = {
    accessToken: secret(),
    refreshToken: secret(),
    idToken: idToken(address, params.get('nonce'), verified),
  };
  vi.stubGlobal('fetch', async (url) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs')
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256' }] });
    if (String(url) !== 'https://oauth2.googleapis.com/token') throw Error('Unexpected provider endpoint');
    return Response.json({
      access_token: issued.accessToken,
      refresh_token: issued.refreshToken,
      id_token: issued.idToken,
      expires_in: 3600,
      token_type: 'Bearer',
    });
  });
  const callback = new URL('/api/auth/callback/google', origin);
  callback.searchParams.set('state', state);
  callback.searchParams.set('code', secret());
  const result = await auth.handler(new Request(callback, { headers: cookies(begin) }));
  expect(db.verification.length).toBe(0);
  return { result, issued };
}

async function login(auth, address) {
  const { result, issued } = await googleCallback(auth, address, true);
  expect(result.headers.get('location')).toBe(origin + '/');
  const headers = cookies(result);
  const session = await auth.api.getSession({ headers });
  expect(session?.user.email).toBe(address);
  const accountId = await checkStored(auth, issued, session.user.id);
  return { headers, issued, accountId, userId: session.user.id };
}

async function refresh(auth, previous, version) {
  const issued = { ...previous.issued, accessToken: secret(), refreshToken: secret() };
  vi.stubGlobal('fetch', async (url, options) => {
    const body = new URLSearchParams(options.body);
    if (
      String(url) !== 'https://oauth2.googleapis.com/token' ||
      body.get('refresh_token') !== previous.issued.refreshToken
    )
      throw Error('Invalid refresh exchange');
    return Response.json({
      access_token: issued.accessToken,
      refresh_token: issued.refreshToken,
      expires_in: 3600,
      token_type: 'Bearer',
    });
  });
  const body = { accountId: previous.accountId, userId: previous.userId };
  const current = await auth.api.getAccessToken({ body });
  expect(current.accessToken === previous.issued.accessToken).toBe(true);
  const result = await auth.api.refreshToken({ body });
  expect(result.accessToken === issued.accessToken).toBe(true);
  await checkStored(auth, issued, previous.userId);
  const row = db.account.find((a) => a.id === previous.accountId);
  for (const token of [row.accessToken, row.refreshToken]) {
    expect(token.startsWith('$ba$' + version + '$')).toBe(true);
  }
  return { ...previous, issued };
}

async function passwordAccount(auth, verified) {
  const signup = await auth.api.signUpEmail({
    body: { email, password, name: 'Local', username: 'localuser' },
    asResponse: true,
  });
  expect(signup.ok).toBe(true);
  const { user } = await signup.json();
  expect(user.emailVerified).toBe(false);
  if (verified) db.user.find((row) => row.id === user.id).emailVerified = true;
  return { id: user.id, headers: cookies(signup) };
}

async function checkOwner(headers, id) {
  const { requireDomainUser } = await import('../domain-session');
  const request = new Request(origin, { headers });
  if (!id) {
    await expect(requireDomainUser(request)).rejects.toMatchObject({ status: 401 });
    return;
  }
  await expect(requireDomainUser(request)).resolves.toEqual({ userId: id });
  expect([...profiles.keys()]).toEqual([id]);
}

async function passwordLogin(auth, value = password) {
  const response = await auth.api.signInEmail({ body: { email, password: value }, asResponse: true });
  expect(response.ok).toBe(true);
  return cookies(response);
}

it.each([
  [false, false],
  [false, true],
  [true, false],
])('rejects repeated linking with local verified=%s and Google verified=%s', async (localVerified, googleVerified) => {
  const auth = await start();
  const local = await passwordAccount(auth, localVerified);
  await checkOwner(local.headers, local.id);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { result } = await googleCallback(auth, email, googleVerified);
    expect(new URL(result.headers.get('location')).searchParams.get('error')).toBe('account_not_linked');
    await checkOwner(cookies(result), null);
    expect(db.session).toHaveLength(1);
    expect(db.account.map((row) => row.providerId)).toEqual(['credential']);
    expect(db.user).toMatchObject([{ id: local.id, emailVerified: localVerified }]);
    await checkOwner(local.headers, local.id);
  }
  await checkOwner(await passwordLogin(auth), local.id);
});

it('links a verified pair once and keeps the same profile after password reset', async () => {
  const auth = await start();
  const local = await passwordAccount(auth, true);
  await checkOwner(local.headers, local.id);
  const associations = () =>
    db.account
      .filter((row) => row.providerId === 'google')
      .map((row) => ({
        id: row.id,
        userId: row.userId,
        accountId: row.accountId,
      }));
  const first = await login(auth, email);
  const linked = [{ id: first.accountId, userId: local.id, accountId: 'google-' + email }];
  expect(associations()).toEqual(linked);
  const repeat = await login(auth, email);
  expect(associations()).toEqual(linked);
  const sessions = [local.headers, first.headers, repeat.headers, await passwordLogin(auth)];
  for (const headers of sessions) await checkOwner(headers, local.id);
  const replacement = secret();
  await auth.api.requestPasswordReset({ body: { email } });
  await auth.api.resetPassword({ body: { token: resetToken, newPassword: replacement } });
  expect(associations()).toEqual(linked);
  for (const headers of sessions) await checkOwner(headers, null);
  await expect(auth.api.signInEmail({ body: { email, password } })).rejects.toMatchObject({
    body: { code: 'INVALID_EMAIL_OR_PASSWORD' },
  });
  await checkOwner(await passwordLogin(auth, replacement), local.id);
  await checkOwner((await login(auth, email)).headers, local.id);
  expect(associations()).toEqual(linked);
});

it('registers a new Google user and returns to the same profile', async () => {
  const auth = await start();
  const first = await login(auth, email);
  await checkOwner(first.headers, first.userId);
  await checkOwner((await login(auth, email)).headers, first.userId);
  expect(db.user).toHaveLength(1);
});

it('supports registration, email and username login without Google', async () => {
  const auth = await start(undefined, legacy, false);
  expect((await auth.$context).socialProviders).toHaveLength(0);
  const local = await passwordAccount(auth, false);
  await checkOwner(local.headers, local.id);
  await checkOwner(await passwordLogin(auth), local.id);
  const response = await auth.api.signInUsername({ body: { username: 'localuser', password }, asResponse: true });
  await checkOwner(cookies(response), local.id);
});

it('restores a protected snapshot, rotates and rolls back with both decryption keys', async () => {
  const first = await login(await start(), email);
  const backupKey = secret();
  const backup = await symmetricEncrypt({ key: backupKey, data: serialize(db).toString('base64') });
  db = deserialize(Buffer.from(await symmetricDecrypt({ key: backupKey, data: backup }), 'base64'));
  const one = secret();
  const two = secret();
  const original = await start();
  expect(Boolean(await original.api.getSession({ headers: first.headers }))).toBe(true);
  const restored = await start('1:' + one);
  const v1 = await refresh(restored, first, 1);
  const signedIn = await login(restored, 'second@example.test');
  const rotated = await start('2:' + two + ',1:' + one);
  expect(Boolean(await rotated.api.getSession({ headers: signedIn.headers }))).toBe(false);
  const second = await login(rotated, 'second@example.test');
  const v2 = await refresh(rotated, v1, 2);
  const rollback = await start('1:' + one + ',2:' + two);
  expect(Boolean(await rollback.api.getSession({ headers: second.headers }))).toBe(false);
  await refresh(rollback, v2, 1);
  expect((await login(rollback, email)).userId === first.userId).toBe(true);
});

it('rejects old sessions after emergency replacement and allows password login with Google disabled', async () => {
  const auth = await start();
  const local = await passwordAccount(auth, true);
  const first = await login(auth, email);
  const replacement = await start(undefined, secret());
  expect(Boolean(await replacement.api.getSession({ headers: first.headers }))).toBe(false);
  await expect(
    replacement.api.getAccessToken({ body: { accountId: first.accountId, userId: first.userId } })
  ).rejects.toMatchObject({ body: { code: 'FAILED_TO_GET_ACCESS_TOKEN' } });
  db.session.length = 0;
  db.verification.length = 0;
  const account = db.account.find((a) => a.providerId === 'google');
  Object.assign(account, { accessToken: null, refreshToken: null, idToken: null });
  expect(Boolean(await auth.api.getSession({ headers: first.headers }))).toBe(false);
  expect((await login(replacement, email)).userId === local.id).toBe(true);
  const disabled = await start(undefined, secret(), false);
  expect((await disabled.$context).socialProviders.length).toBe(0);
  const result = await disabled.api.signInEmail({ body: { email, password } });
  expect(result.user.id === local.id).toBe(true);
});
