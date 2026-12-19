import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';

const issuer = 'https://auth.openai.com';
const keys = createRemoteJWKSet(new URL('/.well-known/jwks.json', issuer));
const direct = 'chatgpt.tokens.use.direct';
const resource = 'https://api.openai.com/v1';
const dynamic = 'dynamic_agent_client';
export const planCallback = 'http://127.0.0.1:14555/auth/callback';

function randomValue() {
  return randomBytes(32).toString('base64url');
}

export function createAuthorization(hostId, previous) {
  const { clientId, subject } = previous ?? {};
  const attempt = {
    state: randomValue(),
    nonce: randomValue(),
    verifier: randomValue(),
    clientId,
    subject,
  };
  const url = new URL('/api/accounts/authorize', issuer);
  url.search = new URLSearchParams({
    ...(clientId ? { client_id: clientId } : { client_id: dynamic, agent_name_hint: 'timey_factory' }),
    ext_agent_host_id: hostId,
    response_type: 'code',
    redirect_uri: planCallback,
    scope: 'openid profile email offline_access resource.invoke ' + direct,
    resource,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
  });
  return { url: url.href, attempt };
}

const receiptData = z.object({
  state: z.string().min(1),
  code: z.string().min(1).optional(),
  client_id: z.string().min(1).optional(),
  error: z.string().optional(),
});

function readReceipt(receipt) {
  try {
    return receiptData.parse(
      JSON.parse(Buffer.from(z.string().max(16384).parse(receipt), 'base64url').toString('utf8'))
    );
  } catch {
    throw Error('Paste the complete confirmation from the local helper.');
  }
}

function issuedClient(attempt, callback) {
  const client = callback.client_id ?? attempt.clientId;
  if ([undefined, dynamic].includes(client)) throw Error('OpenAI did not return a registered client ID.');
  if (![undefined, client].includes(attempt.clientId)) throw Error('The ChatGPT registration changed. Sign in again.');
  return client;
}

function post(path, params) {
  return fetch(issuer + '/api/accounts/oauth/' + path, {
    method: 'POST',
    body: new URLSearchParams(params),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
}

const tokenData = z.object({
  token_type: z.string().regex(/^Bearer$/i),
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  scope: z.string().optional(),
  id_token: z.string().min(1).optional(),
});

function signInAgain(message) {
  return Object.assign(Error(message), { reauthorize: true });
}

const unusableGrant = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

async function exchange(clientId, grant) {
  const response = await post('token', { client_id: clientId, resource, ...grant });
  const body = await response.json().catch(() => null);
  if (unusableGrant.has(body?.error)) throw signInAgain('The ChatGPT authorization expired. Sign in again.');
  const result = tokenData.safeParse(body);
  if (![response.ok, result.success].every(Boolean))
    throw Error('Could not obtain ChatGPT plan credentials. Try again.');
  return result.data;
}

async function identity(clientId, idToken, expected) {
  try {
    const { payload } = await jwtVerify(idToken, keys, {
      issuer,
      audience: clientId,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'sub'],
      subject: expected.subject,
    });
    if (expected.nonce && expected.nonce !== payload.nonce) throw Error();
    return { subject: z.string().min(1).parse(payload.sub), email: z.string().optional().parse(payload.email) };
  } catch {
    throw Error('Unable to verify the ChatGPT identity for this sign-in.');
  }
}

function credentials(token, previous) {
  const scopes = token.scope === undefined ? previous.scopes : token.scope.split(/\s+/);
  if (!scopes?.includes(direct)) throw signInAgain('Allow ChatGPT plan usage before continuing.');
  return {
    ...previous,
    scopes,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    idToken: token.id_token ?? previous.idToken,
    expiresAt: Date.now() + token.expires_in * 1000,
  };
}

export async function finishAuthorization(attempt, receipt) {
  const callback = readReceipt(receipt);
  if (callback.state !== attempt.state) throw Error('The confirmation belongs to a different sign-in.');
  if (callback.error || !callback.code) throw Error('ChatGPT sign-in was not completed.');
  const clientId = issuedClient(attempt, callback);
  const token = await exchange(clientId, {
    grant_type: 'authorization_code',
    code: callback.code,
    code_verifier: attempt.verifier,
    redirect_uri: planCallback,
  });
  const verified = await identity(clientId, token.id_token, attempt);
  return credentials(token, { clientId, ...verified });
}

export async function refreshAuthorization(previous) {
  const token = await exchange(previous.clientId, {
    grant_type: 'refresh_token',
    refresh_token: previous.refreshToken,
  });
  if (token.id_token) await identity(previous.clientId, token.id_token, previous);
  return credentials(token, previous);
}

export async function revokeAuthorization(previous) {
  for (const pause of [0, 300, 1200]) {
    await delay(pause);
    const response = await post('revoke', {
      client_id: previous.clientId,
      token: previous.refreshToken,
      token_type_hint: 'refresh_token',
    }).catch(() => null);
    if (response && response.status < 500) return response.status === 200;
  }
  return false;
}
