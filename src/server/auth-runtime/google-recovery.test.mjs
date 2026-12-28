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
vi.mock('./mail', () => ({ passwordResetDelivery: () => async () => {} }));

beforeEach(() => {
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

function idToken(address, nonce) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'https://accounts.google.com',
    aud: client,
    iat: now,
    exp: now + 600,
    nonce,
    sub: address,
    name: 'Example',
    email: address,
    email_verified: true,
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

async function login(auth, address) {
  const begin = await auth.api.signInSocial({
    body: { provider: 'google', callbackURL: origin + '/' },
    asResponse: true,
  });
  const params = new URL((await begin.json()).url).searchParams;
  const state = params.get('state');
  expect(Boolean(state)).toBe(true);
  expect(db.verification.length).toBe(1);
  expect(db.verification[0].identifier.includes(state)).toBe(false);
  const issued = { accessToken: secret(), refreshToken: secret(), idToken: idToken(address, params.get('nonce')) };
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
  expect(result.headers.get('location') === origin + '/').toBe(true);
  expect(db.verification.length).toBe(0);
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

it('encrypts Google signup, repeat login and linking to an existing password identity', async () => {
  const auth = await start();
  const first = await login(auth, 'new@example.test');
  expect((await login(auth, 'new@example.test')).userId === first.userId).toBe(true);
  const local = await auth.api.signUpEmail({ body: { email, password, name: 'Example' } });
  expect((await login(auth, email)).userId === local.user.id).toBe(true);
  expect(db.user.length).toBe(2);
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
  const local = await auth.api.signUpEmail({ body: { email, password, name: 'Example' } });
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
  expect((await login(replacement, email)).userId === local.user.id).toBe(true);
  const disabled = await start(undefined, secret(), false);
  expect((await disabled.$context).socialProviders.length).toBe(0);
  const result = await disabled.api.signInEmail({ body: { email, password } });
  expect(result.user.id === local.user.id).toBe(true);
});
