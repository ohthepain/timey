import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureFixture } from './factory-capture-fixture.mjs';
import { startFactoryHttp } from './factory-http-fixture.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { createFlowObserver } from './factory-ui/flow-observer.mjs';
import { digest } from './factory-ui/common.mjs';

test('idle HTTP views retain GitHub state; Refresh and edits read current facts', async (t) => {
  const { root, service } = captureFixture(t);
  const stores = await ensureProjectStores(service, { fresh: true });
  const config = { provider: 'github', repository: 'fixture/repo', remote: 'origin', target: 'dev' };
  writeFileSync(join(root, '.issues/issue-delivery-config.json'), JSON.stringify(config));
  let reads = 0,
    failing = false,
    merged = false;
  const provider = {
    config,
    async inspect(number) {
      reads++;
      if (failing) throw Error('GitHub unavailable');
      return {
        number,
        html_url: `https://github.com/fixture/repo/pull/${number}`,
        title: 'Saved title',
        head: { sha: 'candidate', repo: { full_name: config.repository } },
        base: { ref: 'dev', repo: { full_name: config.repository } },
        merged_at: merged ? '2026-11-23T10:00:00Z' : null,
        merge_commit_sha: merged ? 'merged-candidate' : null,
      };
    },
  };
  service.flows = createIssueFlows(service, { deliveryOptions: { provider } });
  const id = '20261025-existing';
  const flow = service.flows.read(service.flows.selected(id));
  flow.destination = { branch: 'dev', pr: 42 };
  await service.flows.store.save(flow, flow.revision);
  const { url, cookie } = await startFactoryHttp(t, service);
  const get = async (path) => {
    const response = await fetch(url + path, { headers: { cookie } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const endpoint = '/api/flow?issue=' + id;
  const initial = await get(endpoint);
  assert.equal(initial.environment.pr.title, 'Saved title');
  assert.equal(reads, 1);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 86_400_000);
  const refresh = stores.refresh.bind(stores);
  let synchronizations = 0;
  stores.refresh = async (...args) => {
    synchronizations++;
    return refresh(...args);
  };
  for (const path of [endpoint, '/api/flow', '/api/project-home', endpoint, '/api/issue-closure?issue=' + id])
    await get(path);
  assert.equal(reads, 1, 'Idle view and navigation performed another GitHub read.');
  assert.equal(synchronizations, 0, 'Display reads synchronized shared storage.');

  failing = true;
  const failed = await get(endpoint + '&refresh=true');
  assert.equal(reads, 2);
  assert.equal(synchronizations, 1);
  assert.equal(failed.environment.pr.title, 'Saved title');
  assert.equal(failed.environment.remoteObservedAt, initial.environment.remoteObservedAt);
  assert.match(failed.environment.remoteError, /GitHub unavailable/);
  for (let i = 0; i < 3; i++) await get(endpoint);
  assert.equal(reads, 2, 'A failed refresh restarted background retries.');
  service.flows.observer = createFlowObserver(service, { provider });
  const reopened = await get(endpoint);
  assert.equal(reads, 2, 'Reopening an observer ignored its retained observation.');
  assert.match(reopened.environment.remoteError, /GitHub unavailable/);

  failing = false;
  const recovered = await get(endpoint + '&refresh=true');
  assert.equal(reads, 3);
  assert.equal(recovered.environment.remoteError, undefined);
  merged = true;
  const response = await fetch(url + '/api/flow-action', {
    method: 'POST',
    headers: { cookie, origin: url, 'content-type': 'application/json', 'x-factory-action': 'manual' },
    body: JSON.stringify({
      action: 'rename-issue',
      issueId: id,
      revision: recovered.flow.revision,
      previousTitle: recovered.issue.title,
      title: 'Must not change',
    }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /merged.*read.only/i);
  assert.equal(reads, 4, 'Editing trusted the saved PR observation.');
  assert.equal(service.flows.selected(id).title, recovered.issue.title);
  await get(endpoint);
  assert.equal(reads, 4, 'A retained merge caused another passive GitHub read.');
});

test(
  'opening an issue renders the saved Flow while its first GitHub observation is pending',
  { timeout: 6000 },
  async (t) => {
    const { root, service } = captureFixture(t);
    await ensureProjectStores(service, { fresh: true });
    const config = { provider: 'github', repository: 'fixture/repo', remote: 'origin', target: 'dev' };
    writeFileSync(join(root, '.issues/issue-delivery-config.json'), JSON.stringify(config));
    const lookup = Promise.withResolvers();
    const notified = Promise.withResolvers();
    t.after(() => lookup.resolve(null));
    const id = '20261025-existing';
    const observation = join(root, '.issues/store-runtime/github-observations', digest(id) + '.json');
    const provider = { config, inspect: () => lookup.promise };
    service.flows = createIssueFlows(service, { deliveryOptions: { provider } });
    const flow = service.flows.read(service.flows.selected(id));
    flow.destination = { branch: 'dev', pr: 42 };
    await service.flows.store.save(flow, flow.revision);
    const { url, cookie } = await startFactoryHttp(t, service);
    const notify = service.flowChanges.notify;
    t.mock.method(service.flowChanges, 'notify', (kind, issue) => {
      notify(kind, issue);
      if (issue === id && existsSync(observation)) notified.resolve();
    });
    const endpoint = url + '/api/flow?issue=' + id + '&view=selected';
    const read = async () => {
      const response = await fetch(endpoint, { headers: { cookie }, signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      return response.json();
    };
    const initial = await read();
    assert.equal(initial.issue.id, id);
    assert.equal(initial.environment.pr, null);
    assert.equal(initial.environment.remotePending, true);
    lookup.resolve({
      number: 42,
      title: 'Observed PR',
      head: { sha: 'candidate', repo: { full_name: config.repository } },
      base: { ref: 'dev', repo: { full_name: config.repository } },
    });
    await notified.promise;
    const observed = await read();
    assert.equal(observed.environment.pr.title, 'Observed PR');
    assert.equal(observed.environment.remotePending, false);
  }
);

test('a display reports unknown Git state until the checkout is observed and a refresh always rechecks', async (t) => {
  const { root, service } = captureFixture(t);
  const id = '20261025-existing';
  const flows = createIssueFlows(service);
  const flow = flows.read(flows.selected(id));
  const observer = createFlowObserver(service);
  const ready = Promise.withResolvers();
  let notifications = 0;
  service.flowChanges = {
    notify(topic, issue) {
      notifications++;
      ready.resolve([topic, issue]);
    },
  };
  const pending = observer.display(flow);
  assert.equal(pending.checkoutPending, true);
  assert.equal(pending.dirty, null);
  assert.deepEqual(observer.display(flow), pending);
  assert.deepEqual(await ready.promise, ['flow', id]);
  const observed = observer.display(flow);
  assert.ok(observed.head);
  assert.equal(observed.dirty, false);
  assert.equal(notifications, 1);
  writeFileSync(join(root, 'source.js'), 'changed');
  assert.equal((await observer.observe(flow, { refresh: true })).dirty, true);
  assert.equal(observer.display(flow).checkoutPending, true);
  observer.invalidateDisplay(id);
});
