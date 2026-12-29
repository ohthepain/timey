import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FactoryUI } from './factory-test-service.mjs';
import { BlockCatalog, userBlocks } from './factory-ui/block-catalog.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { newFlow } from './factory-ui/flow-store.mjs';
import { createFactoryServer } from './factory-ui/http.mjs';
import { closeProjectStores, ensureProjectStores } from './factory-ui/stores/runtime.mjs';

const evidenceDirectory = join(process.cwd(), '.issues/evidence');
export function fixtureProject(t, issues) {
  mkdirSync(evidenceDirectory, { recursive: true });
  const root = mkdtempSync(join(evidenceDirectory, 'fixer-fixture-'));
  const servers = [];
  t.after(async () => {
    for (const factory of servers) await factory.close();
    rmSync(root, { recursive: true, force: true });
  });
  const git = (...args) =>
    execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' })
      .toString()
      .trim();
  git('init', '-q', '-b', 'dev');
  git('config', 'core.hooksPath', '/dev/null');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'Fixture'
  );
  mkdirSync(join(root, '.issues'));
  cpSync(new URL('../.issues/triage-labels.md', import.meta.url), join(root, '.issues/triage-labels.md'));
  writeFileSync(
    join(root, '.issues/issue-numbers.json'),
    JSON.stringify({ version: 1, next: 51, issues: Object.fromEntries(issues.map(({ id, number }) => [id, number])) })
  );
  if (issues.some(({ approval }) => approval)) {
    const source = readFileSync(new URL('../factory/system/flow/blocks/merge.md', import.meta.url), 'utf8');
    mkdirSync(join(root, userBlocks), { recursive: true });
    writeFileSync(
      join(root, userBlocks, 'merge.md'),
      source.replace('"policy": "automatic"', '"policy": "human-first"')
    );
  }
  const catalog = new BlockCatalog(root).read().entries;
  for (const { id, title, block = 'work', approval } of issues) {
    const requestType = block === 'investigate' ? 'investigation' : 'feature';
    const content = `---\nid: ${id}\ntitle: ${title}\nstate: backlog\ncreated: 2026-12-01T10:00:00Z\nrequest_type: ${requestType}\n---\n\n## Original request\n\n${title}.\n`;
    const flow = newFlow(
      { id, title, content, request_type: requestType },
      { remote: 'origin', branch: 'dev', base: null },
      catalog
    );
    flow.blocks = flow.blocks.filter(({ kind }) => ['request', block].includes(kind));
    flow.blocks[0].data.fields = { type: requestType, goal: title };
    flow.blocks[1].after = ['request'];
    if (requestType === 'investigation') {
      flow.startingPoint = { ref: 'refs/heads/dev', name: 'dev', commit: git('rev-parse', 'dev') };
    }
    if (approval) flow.blocks[1].attempts.push(approval);
    flow.executionSettings = { values: { branch: 'dev' }, sources: {}, basis: 'fixture' };
    const directory = join(root, '.issues/flows', id);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'flow.json'), JSON.stringify(flow));
    writeFileSync(join(root, '.issues', id + '.md'), content);
  }
  return { root, servers };
}

export async function startFactory(fixture, run, { beforeListen, actionsRecoveryProbe, clarify, ...options } = {}) {
  const { root } = fixture;
  const service = new FactoryUI(root);
  service.flows = createIssueFlows(service, {
    executor: { run, close() {} },
    observer: { observe: async () => ({}) },
    actionsRecoveryProbe,
    clarify,
  });
  const stores = await ensureProjectStores(service, { fresh: true });
  beforeListen?.(stores);
  const server = createFactoryServer(service, {
    telemetry: { start() {}, close() {} },
    fixer: { manual: true },
    ...options,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await closeProjectStores(service);
    service.close();
  };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const page = await fetch(url);
    assert.equal(page.ok, true);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    await page.arrayBuffer();
    const headers = { cookie, origin: url, 'content-type': 'application/json', 'x-factory-action': 'manual' };
    const request = async (path, body) => {
      const response = await fetch(url + '/api/' + path, {
        method: body ? 'POST' : 'GET',
        headers,
        ...(body && { body: JSON.stringify(body) }),
      });
      const value = await response.json();
      assert.equal(response.status, 200, JSON.stringify(value));
      return value;
    };
    const factory = { service, stores, url, instance: server.instanceId, request, close };
    fixture.servers.push(factory);
    return factory;
  } catch (error) {
    await close();
    throw error;
  }
}

export async function waitFor(observe, description) {
  const deadline = Date.now() + 4_000;
  do {
    const value = await observe();
    if (value) return value;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

export function issueFlow(factory, issue) {
  return factory.request('flow?issue=' + issue.id);
}
