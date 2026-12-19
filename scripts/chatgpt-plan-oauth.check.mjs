import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { callbackServer } from './factory-chatgpt.mjs';
import {
  createAuthorization,
  finishAuthorization,
  refreshAuthorization,
  revokeAuthorization,
  planCallback,
} from './factory-ui/chatgpt-plan-oauth.mjs';

const host = 'urn:uuid:' + randomUUID();
const issuer = 'https://auth.openai.com';
const clientId = 'oaiapp_fixture';
const pair = await generateKeyPair('RS256');
const scope = 'openid profile email resource.invoke offline_access chatgpt.tokens.use.direct';

function mockProvider(t) {
  const calls = [];
  const body = {
    access_token: 'first',
    refresh_token: 'initial-refresh',
    token_type: 'Bearer',
    expires_in: 3600,
    scope,
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === issuer + '/.well-known/jwks.json') return Response.json({ keys: [await exportJWK(pair.publicKey)] });
    calls.push({ url, params: Object.fromEntries(options.body) });
    if (url.endsWith('/revoke')) return new Response(null);
    return Response.json(body);
  });
  return { calls, body };
}
function receipt(attempt, fields = {}) {
  return Buffer.from(
    JSON.stringify({ state: attempt.state, code: 'test-code', client_id: clientId, ...fields })
  ).toString('base64url');
}
async function sign(attempt, override = {}) {
  return new SignJWT({
    nonce: attempt.nonce,
    sub: 'person',
    iss: issuer,
    aud: clientId,
    email: 'person@example.org',
    exp: Math.floor(Date.now() / 1000) + 300,
    ...override,
  })
    .setProtectedHeader({ alg: 'RS256' })
    .sign(pair.privateKey);
}

test('ChatGPT plan registration verifies identity, exchanges the bound code and rotates credentials', async (t) => {
  const { calls, body } = mockProvider(t);
  const { url, attempt } = createAuthorization(host);
  const params = new URL(url).searchParams;
  assert.equal(params.get('ext_agent_host_id'), host);
  assert.equal(params.get('client_id'), 'dynamic_agent_client');
  assert.equal(params.get('code_challenge'), createHash('sha256').update(attempt.verifier).digest('base64url'));
  assert.equal(params.get('redirect_uri'), planCallback);
  assert.deepEqual(new Set(params.get('scope').split(' ')), new Set(scope.split(' ')));
  body.id_token = await sign(attempt);
  const saved = await finishAuthorization(attempt, receipt(attempt));
  assert.equal(saved.subject, 'person');
  assert.equal(calls[0].params.client_id, clientId);
  assert.equal(calls[0].params.code_verifier, attempt.verifier);
  assert.equal(calls[0].params.redirect_uri, planCallback);
  assert.equal(calls[0].params.resource, 'https://api.openai.com/v1');
  Object.assign(body, { id_token: undefined, scope: undefined, access_token: 'renewed', refresh_token: 'replacement' });
  const next = await refreshAuthorization(saved);
  assert.equal(next.accessToken, 'renewed');
  assert.equal(next.refreshToken, 'replacement');
  assert.equal(next.idToken, saved.idToken);
  assert.equal(calls[1].params.refresh_token, 'initial-refresh');
  assert.equal(calls[1].params.scope, undefined);
  assert.equal(await revokeAuthorization(next), true);
  assert.equal(calls[2].params.token, 'replacement');
});

test('declined, mismatched and incomplete callbacks never exchange a code', async (t) => {
  const { calls } = mockProvider(t);
  const { attempt } = createAuthorization(host);
  for (const fields of [
    { state: 'wrong' },
    { error: 'access_denied' },
    { client_id: undefined },
    { client_id: 'dynamic_agent_client' },
  ])
    await assert.rejects(finishAuthorization(attempt, receipt(attempt, fields)));
  assert.equal(calls.length, 0);
});

test('returning users keep the same account and must authorize plan usage', async (t) => {
  const { body } = mockProvider(t);
  const { url, attempt } = createAuthorization(host, { clientId, subject: 'person' });
  assert.equal(new URL(url).searchParams.has('agent_name_hint'), false);
  const confirm = () => finishAuthorization(attempt, receipt(attempt, { client_id: undefined }));
  await assert.rejects(finishAuthorization(attempt, receipt(attempt, { client_id: 'other' })), /registration changed/);
  for (const claims of [{ sub: 'other' }, { nonce: 'bad' }, { aud: 'other' }, { exp: 1 }, { iss: 'other' }]) {
    body.id_token = await sign(attempt, claims);
    await assert.rejects(confirm(), /verify/);
  }
  body.id_token = await sign(attempt);
  body.scope = 'openid';
  await assert.rejects(confirm(), /Allow ChatGPT plan usage/);
  body.scope = scope;
  const saved = await confirm();
  assert.equal(saved.clientId, clientId);
  for (const error of [
    'invalid_grant',
    'invalid_refresh_token',
    'token_expired',
    'refresh_token_expired',
    'refresh_token_invalidated',
    'refresh_token_reused',
  ]) {
    body.error = error;
    await assert.rejects(refreshAuthorization(saved), { reauthorize: true });
  }
});

function get(server, path) {
  return new Promise((resolve, reject) => {
    request(
      { host: '127.0.0.1', port: server.address().port, path, headers: { Host: new URL(planCallback).host } },
      async (response) => {
        let html = '';
        for await (const chunk of response) html += chunk;
        resolve({ response, html });
      }
    )
      .on('error', reject)
      .end();
  });
}
test('loopback callback displays only the one-time fields and closes the listener', async (t) => {
  const server = callbackServer();
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { response, html } = await get(server, '/auth/callback?state=s&code=c&client_id=i&unwanted=private');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
  const encoded = html.match(/<textarea[^>]+>([^<]+)/)[1];
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64url').toString()), { state: 's', code: 'c', client_id: 'i' });
  assert.equal(server.listening, false);
});
