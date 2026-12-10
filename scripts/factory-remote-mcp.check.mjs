import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { FactoryUI } from './factory-test-service.mjs';
import { factoryGitFixture } from './git-fixture.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createRemoteMcpAccess } from './factory-ui/remote-mcp-auth.mjs';

const origin = 'https://staging.factoryfresh.org';
const issuer = 'https://identity.example.test';
const metadataPath = '/.well-known/oauth-protected-resource/mcp';
const hosted = {
  origin: 'https://factory.staging.factoryfresh.org',
  host: 'factory.staging.factoryfresh.org',
  subjects: ['factory-operator'],
};

async function fixtureAccess() {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const access = createRemoteMcpAccess({ origin, issuer, operators: { operator: 'factory-operator' } }, keys);
  const token = ({ subject = 'operator', audience = origin + '/mcp', exp = '1h', type = 'at+jwt' } = {}) =>
    new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', typ: type })
      .setIssuer(issuer)
      .setSubject(subject)
      .setAudience(audience)
      .setExpirationTime(exp)
      .sign(privateKey);
  return { access, token };
}

function factoryRequest(port, path, { host = new URL(origin).host, method = 'GET', body, ...headers } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { Host: host, ...headers } }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

function configureFlows(service) {
  const run = async ({ block }) => {
    if (block.kind === 'cleanup') return { summary: 'Disposable cleanup completed.' };
    throw Object.assign(Error('Disposable run is waiting for review.'), {
      humanInput: { kind: 'pr-review', message: 'Review the disposable result in Factory.' },
    });
  };
  return createIssueFlows(service, {
    clarify: async () => ({ artifacts: { values: { type: 'feature', goal: 'Confirm the remote MCP workflow' } } }),
    executor: { run, close() {} },
  });
}

async function fixture(t) {
  const { root, git } = factoryGitFixture(t, 'remote-mcp-');
  writeFileSync(join(root, '.gitignore'), '.issues/\n');
  copyFileSync(new URL('../.issues/triage-labels.md', import.meta.url), join(root, '.issues/triage-labels.md'));
  git('add', '.');
  git('commit', '-qm', 'Initialize disposable project');
  git('branch', 'dev');
  const service = new FactoryUI(root);
  service.flows = configureFlows(service);
  const { access, token } = await fixtureAccess();
  const server = createFactoryServer(service, { hosted, remoteMcp: access });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    service.close();
  });
  const port = server.address().port;
  const ask = (path, options) => factoryRequest(port, path, options);
  return { token, ask, port };
}

async function mcpClient(t, { ask, token }) {
  const client = new Client({ name: 'factory-mcp-fixture', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + (await token()) } },
    fetch: async (url, init) => {
      const result = await ask(new URL(url).pathname, {
        method: init.method,
        body: JSON.parse(init.body ?? 'null'),
        ...Object.fromEntries(new Headers(init.headers)),
      });
      return new Response(result.text || null, { status: result.status, headers: result.headers });
    },
  });
  await client.connect(transport);
  t.after(() => client.close());
  return client;
}

async function factoryBrowser(ask) {
  const identity = { host: hosted.host, 'x-amzn-oidc-identity': 'factory-operator' };
  const page = await ask('/', identity);
  assert.equal(page.status, 200);
  const cookie = page.headers['set-cookie'][0].split(';')[0];
  return async (path) => {
    const result = await ask(path, { ...identity, cookie });
    assert.equal(result.status, 200, result.text);
    return JSON.parse(result.text);
  };
}

async function tool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  return JSON.parse(result.content[0].text);
}

async function expectToolError(client, name, args, expected) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, expected);
}

async function waitForStatus(read, condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = await read();
    if (condition(state)) return state;
    await delay(25);
  }
  assert.fail('Timed out waiting for the saved route state.');
}

function waitForRoute(client, issueId, condition) {
  return waitForStatus(() => tool(client, 'issue_status', { issueId }), condition);
}

test('every MCP call requires an operator access token for this resource', async (t) => {
  const { ask, token } = await fixture(t);
  const metadata = await ask(metadataPath);
  assert.equal(metadata.status, 200);
  assert.deepEqual(JSON.parse(metadata.text), {
    resource: origin + '/mcp',
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
  });

  const call = (name, args, headers) =>
    ask('/mcp', {
      method: 'POST',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      ...headers,
    });
  const anonymous = await call('issues_list', {}, { 'x-amzn-oidc-identity': 'factory-operator' });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers['www-authenticate'], `Bearer resource_metadata="${origin}${metadataPath}"`);
  for (const [claims, status] of [
    [{ subject: 'stranger' }, 403],
    [{ audience: hosted.origin }, 401],
    [{ exp: '0s' }, 401],
    [{ type: 'JWT' }, 401],
  ]) {
    const rejected = await call(
      'issue_create',
      { description: 'Unauthorized issue' },
      {
        authorization: 'Bearer ' + (await token(claims)),
      }
    );
    assert.equal(rejected.status, status);
  }
  const authorization = 'Bearer ' + (await token());
  assert.equal((await call('issues_list', {}, { origin: 'https://other.example.test', authorization })).status, 403);
  assert.equal((await ask('/api/queue', { authorization })).status, 400);
  const browser = await factoryBrowser(ask);
  assert.deepEqual((await browser('/api/queue')).issues, []);
});

async function listTools(client) {
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map(({ name }) => name),
    [
      'issues_list',
      'issue_read',
      'issue_create',
      'issue_edit',
      'issue_start',
      'issue_status',
      'issue_close',
      'issue_archive',
    ]
  );
  assert.equal(tools.find(({ name }) => name === 'issue_status').annotations.readOnlyHint, true);
  assert.equal(tools.find(({ name }) => name === 'issue_close').annotations.destructiveHint, true);
  await expectToolError(client, 'local_notes', {}, /registered issue tool/);
}

async function createAndEdit(client, browser) {
  const description = 'Disposable MCP workflow proof';
  const create = { description, type: 'feature', requestId: '6dc39601-79ba-4ec1-9ae4-2bc2988eb0e9' };
  const { issueId } = await tool(client, 'issue_create', create);
  assert.equal((await tool(client, 'issue_create', create)).issueId, issueId);
  assert.equal((await tool(client, 'issues_list', {})).issues[0].id, issueId);
  const idle = await tool(client, 'issue_status', { issueId });
  assert.equal(idle.route.mode, 'paused');
  assert.ok(idle.blocks.every(({ attemptId }) => !attemptId));

  const {
    issues: [read],
  } = await tool(client, 'issues_list', { issueId });
  const report = await tool(client, 'issue_read', { issueId });
  const saved = await browser('/api/issue-report?issue=' + issueId);
  assert.equal(report.report, saved.content);
  assert.equal(read.originalPrompt, description);
  await tool(client, 'issue_edit', {
    issueId,
    action: 'edit-request',
    revision: read.revision,
    originalPrompt: description + ' edited',
  });
  await waitForRoute(client, issueId, ({ blocks }) => blocks.some(({ status }) => status === 'completed'));
  const {
    issues: [edited],
  } = await tool(client, 'issues_list', { issueId });
  assert.equal(edited.originalPrompt, description + ' edited');
  const view = await browser('/api/flow?view=selected&issue=' + issueId);
  assert.equal(view.flow.revision, edited.revision);
  assert.equal(view.autoplay.mode, 'paused');
  return edited;
}

async function lifecycle(client, browser) {
  const { id: issueId, revision } = await createAndEdit(client, browser);
  await expectToolError(
    client,
    'issue_edit',
    { issueId, revision: revision - 1, action: 'edit-request', originalPrompt: 'Stale edit' },
    /changed/
  );
  assert.equal((await tool(client, 'issue_start', { issueId, revision })).status, 'accepted');
  const waiting = await waitForRoute(
    client,
    issueId,
    (state) => state.waiting?.kind === 'pr-review' && state.route.mode === 'paused'
  );
  assert.match(waiting.waiting.message, /Review the disposable result/);
  assert.match(waiting.blocker.message, /waiting for review/);
  assert.ok(waiting.blocks.some(({ status, attemptId }) => status === 'blocked' && attemptId));
  const live = await browser('/api/flow?view=selected&issue=' + issueId);
  assert.equal(live.humanInput.kind, waiting.waiting.kind);
  assert.equal(live.lastBlockingError.message, waiting.blocker.message);

  const {
    issues: [read],
  } = await tool(client, 'issues_list', { issueId });
  const resolution = read.closureReasons.find(({ id }) => id === 'wont-do').id;
  const closed = await tool(client, 'issue_close', {
    issueId,
    revision: read.revision,
    reportBasis: read.reportBasis,
    resolution,
    details: 'Disposable check finished.',
  });
  assert.equal(closed.closure.reason, resolution);
  await waitForStatus(
    () => browser('/api/flow?view=selected&issue=' + issueId),
    ({ flow }) => flow.closing?.complete === true
  );
  const checkLocation = async (location) => {
    const local = await browser('/api/issue-storage?location=' + location);
    const remote = await tool(client, 'issues_list', { issueId, location });
    assert.equal(local.issues[0].id, issueId);
    assert.equal(remote.issues[0].id, issueId);
  };
  await checkLocation('closed');
  assert.deepEqual((await tool(client, 'issues_list', { issueId, location: 'archive' })).issues, []);
  const archived = await tool(client, 'issue_archive', { issueId });
  assert.equal(archived.results[0].status, 'archived');
  await checkLocation('archive');
}

test('authenticated MCP client uses Factory records for the disposable issue lifecycle', async (t) => {
  const f = await fixture(t);
  const client = await mcpClient(t, f);
  await listTools(client);
  const browser = await factoryBrowser(f.ask);
  await lifecycle(client, browser);
});

test('MCP cannot start, close, or archive an issue awaiting Factory approval', async (t) => {
  const f = await fixture(t);
  const client = await mcpClient(t, f);
  const { issueId } = await tool(client, 'issue_create', {
    description: 'Disposable issue requiring approval',
    type: 'feature',
    requestId: '1696d214-ba1a-4f85-9816-384e4ade2380',
    needsApproval: true,
  });
  const {
    issues: [{ revision, reportBasis }],
  } = await tool(client, 'issues_list', { issueId });
  await expectToolError(client, 'issue_start', { issueId, revision }, /Approve this issue/);
  const close = await tool(client, 'issue_close', { issueId, revision, reportBasis, resolution: 'wont-do' });
  assert.equal(close.status, 'awaiting-approval');
  const archive = await tool(client, 'issue_archive', { issueId });
  assert.equal(archive.results[0].status, 'failed');
  const current = await tool(client, 'issue_status', { issueId });
  assert.equal(current.issue.state, 'needs-approval');
  assert.equal(current.waiting.kind, 'issue-approval');
  assert.equal(current.issue.location, 'open');
});
