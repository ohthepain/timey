import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readdirSync, rmdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { factory } from './factory-ledger.mjs';
import { FactoryUI } from './factory-test-service.mjs';
import { createFlowExecutor } from './factory-ui/flow-executor.mjs';
import { readQueue } from './factory-ui/data.mjs';
import { ownsReservedBranch, reserveIssueBranch } from './factory-ui/issue-branch.mjs';
import { git } from './factory-ui/common.mjs';
import { deliveryFixture } from './factory-workflow-fixture.mjs';

const title = 'Configurable merge slots';
const expected = 'codex/483-configurable-merge-slots';

function report({ root, id }, name) {
  writeFileSync(join(root, '.issues', id + '.md'), `---\nid: ${id}\ntitle: ${name}\nstate: verify\n---\n${name}\n`);
}

function repository(t) {
  const { queue } = deliveryFixture(t);
  queue.git('branch', '-M', 'main');
  queue.git('remote', 'add', 'origin', queue.root);
  queue.git('fetch', 'origin', 'main');
  return queue;
}

function createStore(queue, id) {
  const root = join(realpathSync(queue.root), '.issues', id);
  queue.git('worktree', 'add', '--detach', root, 'HEAD');
  const dir = join(root, '.issues');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'triage-labels.md'), '| ready-to-verify | verify | commit |\n| closed | closed | — |\n');
  writeFileSync(
    join(dir, 'git-settings.json'),
    JSON.stringify({ provider: 'github', repository: 'fixture/timey', remote: 'origin', target: 'main' })
  );
  writeFileSync(join(dir, 'issue-numbers.json'), JSON.stringify({ version: 1, next: 484, issues: { [id]: 483 } }));
  factory(root).init();
  return { root, id };
}

async function observe(service, id) {
  const checkout = await service.prepareIssueChatCheckout(id);
  const branch = git(checkout, 'branch', '--show-current');
  assert.equal(checkout, join(service.root, '.issues/issue-work', id));
  assert.equal(service.lifecycleRuns[id].chatCheckout.branch, branch);
  return { id, branch, checkout };
}

async function createAndRetry(store) {
  const { root, id } = store;
  report(store, title);
  const service = new FactoryUI(root);
  service.ownServer = () => {};
  try {
    const [issue] = readQueue(root).issues;
    assert.equal(issue.issueNumber, 483);
    assert.equal(issue.title, title);
    const first = await observe(service, id);
    report(store, 'Changed title');
    assert.equal(readQueue(root).issues[0].title, 'Changed title');
    assert.deepEqual(await observe(service, id), first);
    assert.deepEqual(await observe(service, id), first);
    return first;
  } finally {
    service.close();
  }
}

async function concurrentCheckout(store) {
  const worker = new Worker(new URL(import.meta.url), { workerData: store });
  const [result] = await once(worker, 'message');
  return result;
}

async function initialWork(service, onWorkspace) {
  service.ownServer = () => {};
  const [issue] = readQueue(service.root).issues;
  return createFlowExecutor(service).run({
    issue,
    flow: { issueId: issue.id, type: 'feature', target: { branch: 'main', remote: 'origin' }, blocks: [] },
    block: { id: 'work', kind: 'work' },
    definition: { usable: true, prompt: 'Prepare checkout' },
    attempt: { id: 'initial' },
    onWorkspace,
  });
}

async function interruptWork(queue, store) {
  report(store, title);
  const path = join(store.root, '.issues/issue-work', store.id);
  mkdirSync(path, { recursive: true });
  const service = new FactoryUI(store.root);
  try {
    await assert.rejects(initialWork(service), /existing issue folder needs reconciliation/);
    assert.equal(ownsReservedBranch(store.root, store.id, expected, ''), true);
    assert.equal(queue.git('branch', '--list', expected), '');
    assert.equal(service.lifecycleRuns[store.id]?.chatCheckout, undefined);
  } finally {
    service.close();
    rmdirSync(path);
  }
}

async function retryWork(t, store, rename) {
  const service = new FactoryUI(store.root);
  t.after(() => service.close());
  if (rename) report(store, rename);
  const stop = Error('Checkout ready');
  await assert.rejects(
    initialWork(service, () => {
      throw stop;
    }),
    (error) => error === stop
  );
  const workspace = service.lifecycleRuns[store.id].chatCheckout;
  assert.equal(git(workspace.checkout, 'branch', '--show-current'), workspace.branch);
  return workspace;
}

if (!isMainThread) {
  parentPort.postMessage(await createAndRetry(workerData));
} else {
  test('Work recovers its reservation after interruption, Factory restart and rename', async (t) => {
    const queue = repository(t);
    const store = createStore(queue, '20261227-retry');
    await interruptWork(queue, store);
    const { branch, checkout } = await retryWork(t, store, 'Changed title');
    assert.equal(branch, expected);
    const directory = join(
      queue.git('rev-parse', '--path-format=absolute', '--git-common-dir'),
      'factory-issue-branches'
    );
    assert.deepEqual(readdirSync(directory), [expected.slice(6)]);
    const paths = queue
      .git('worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree ' + store.root + '/.issues/issue-work/'));
    assert.deepEqual(paths, ['worktree ' + checkout]);
    t.diagnostic(JSON.stringify({ branch, checkout, reservations: readdirSync(directory) }));
  });

  test('Work skips a reserved name taken independently before retry', async (t) => {
    const queue = repository(t);
    const store = createStore(queue, '20261227-conflict');
    await interruptWork(queue, store);
    queue.git('branch', expected);
    const { branch } = await retryWork(t, store);
    assert.equal(branch, expected + '-2');
    assert.equal(queue.git('rev-parse', expected), queue.git('rev-parse', 'HEAD'));
  });

  test('Only the same workspace suffix can recover a pending reservation', (t) => {
    const queue = repository(t);
    const issue = { id: '20261227-followup', issueNumber: 483, title };
    const suffix = '-follow-up-12345678';
    assert.equal(reserveIssueBranch(queue.root, issue, 'main', suffix), expected + suffix);
    assert.equal(reserveIssueBranch(queue.root, issue, 'main'), expected);
    issue.title = 'Renamed';
    assert.equal(reserveIssueBranch(queue.root, issue, 'main', suffix), expected + suffix);
  });

  test('Factory skips existing local and remote-tracking names for a punctuation-heavy title', async (t) => {
    const queue = repository(t);
    const store = createStore(queue, '20261227-gamma');
    report(store, 'Cónfigurable / MERGE..slots ~^?*');
    queue.git('branch', expected);
    const remote = 'refs/remotes/origin/' + expected + '-2';
    queue.git('update-ref', remote, 'HEAD');
    const service = new FactoryUI(store.root);
    t.after(() => service.close());
    service.ownServer = () => {};
    const { branch } = await observe(service, store.id);
    assert.equal(branch, expected + '-3');
    assert.equal(queue.git('rev-parse', expected), queue.git('rev-parse', 'HEAD'));
    assert.equal(queue.git('rev-parse', remote), queue.git('rev-parse', 'HEAD'));
    assert.equal(ownsReservedBranch(store.root, store.id, expected), false);
  });

  test('Factory assigns distinct persistent branches to concurrent issues in independent file stores sharing Git', async (t) => {
    const queue = repository(t);
    const stores = ['20261227-alpha', '20261227-beta'].map((id) => createStore(queue, id));
    const results = await Promise.all(stores.map(concurrentCheckout));
    const names = results.map((row) => row.branch);
    assert.ok(names.includes(expected));
    assert.equal(new Set(names).size, 2);
    for (const [index, store] of stores.entries()) {
      const service = new FactoryUI(store.root);
      service.ownServer = () => {};
      try {
        const restarted = await observe(service, store.id);
        assert.deepEqual(restarted, results[index]);
        assert.ok(restarted.branch.startsWith(expected));
        assert.equal(ownsReservedBranch(store.root, store.id, restarted.branch), true);
        assert.equal(ownsReservedBranch(store.root, stores[1 - index].id, restarted.branch), false);
        t.diagnostic(
          JSON.stringify({
            ...restarted,
            issueNumber: 483,
            title,
            retainedAfter: ['rename', 'retry', 'Factory restart'],
          })
        );
      } finally {
        service.close();
      }
    }
    assert.deepEqual(
      queue.git('branch', '--format=%(refname:short)', '--list', 'codex/*').split('\n').sort(),
      names.sort()
    );
  });
}
