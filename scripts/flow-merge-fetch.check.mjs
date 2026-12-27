import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { cleanEnvironment, git } from './factory-ui/common.mjs';
import { deliveryConnection } from './factory-ui/delivery-connection.mjs';
import { withMergeFetches } from './factory-ui/flow-update-branch.mjs';

const exec = promisify(execFile);
const target = { remote: 'origin', branch: 'dev' };
const invoke = (cwd) => (command, args) => exec(command, args, { cwd, env: cleanEnvironment() });

function linkedWorktrees(t) {
  const root = mkdtempSync(join(tmpdir(), 'merge-fetch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, 'upstream');
  const first = join(root, 'first');
  const second = join(root, 'second');
  git(root, 'init', '-b', 'dev', upstream);
  const advance = () => {
    git(
      upstream,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--allow-empty',
      '-m',
      'advance'
    );
    return git(upstream, 'rev-parse', 'HEAD');
  };
  const initial = advance();
  git(root, 'clone', upstream, first);
  git(first, 'worktree', 'add', '--detach', second);
  const tracking = () => git(first, 'rev-parse', 'refs/remotes/origin/dev');
  const refs = () => git(first, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n');
  const heads = [first, second].map((cwd) =>
    git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD')
  );
  for (const head of heads) writeFileSync(head, 'unchanged');
  const checkHeads = () => {
    for (const head of heads) assert.equal(readFileSync(head, 'utf8'), 'unchanged');
  };
  return { first, second, upstream, advance, initial, tracking, refs, checkHeads };
}

for (const outcome of ['success', 'failure', 'cancellation']) {
  test('Overlapping Merge fetches preserve the other worktree’s refs after ' + outcome, async (t) => {
    const { first, second, advance, initial, tracking, refs, checkHeads } = linkedWorktrees(t);
    const original = refs();
    await withMergeFetches(first, async (refresh) => {
      assert.equal(await refresh(target, invoke(first)), initial);
      const owned = refs();
      const added = owned.filter((ref) => !original.includes(ref));
      assert.equal(added.length, 1);
      const [name] = added[0].split(' ');
      const next = advance();
      const attempt = withMergeFetches(second, async (fetchBranch) => {
        const revisions = await Promise.all([refresh(target, invoke(first)), fetchBranch(target, invoke(second))]);
        assert.deepEqual(revisions, [next, next]);
        assert.equal(tracking(), initial);
        assert.equal(refs().filter((ref) => ref.endsWith(next)).length, 2);
        t.diagnostic(JSON.stringify({ initial, revisions, tracking: tracking() }));
        if (outcome === 'failure') await fetchBranch({ ...target, branch: 'missing' }, invoke(second));
        if (outcome === 'cancellation') await fetchBranch(target, interruptFetch(second));
      });
      if (outcome === 'failure') await assert.rejects(attempt, /couldn't find remote ref refs\/heads\/missing/i);
      else if (outcome === 'cancellation') await assert.rejects(attempt, { name: 'AbortError' });
      else await attempt;
      assert.deepEqual(refs().sort(), [...original, name + ' ' + next].sort());
    });
    assert.deepEqual(refs(), original);
    checkHeads();
  });
}

function interruptFetch(cwd) {
  return (command, args) => {
    const controller = new AbortController();
    const upload = '--upload-pack=echo ready >&2; read unused; exit 1 #';
    const pending = exec(command, ['fetch', upload, ...args.slice(1)], {
      cwd,
      env: cleanEnvironment(),
      signal: controller.signal,
      timeout: 5000,
    });
    pending.child.stderr.on('data', (message) => {
      if (message.includes('ready')) controller.abort();
    });
    return pending;
  };
}

test('A private destination alone still advances the configured tracking ref', (t) => {
  const { first, advance, tracking, initial } = linkedWorktrees(t);
  const next = advance();
  assert.equal(tracking(), initial);
  git(first, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', '+refs/heads/dev:refs/control/dev');
  assert.equal(git(first, 'rev-parse', 'refs/control/dev'), next);
  assert.equal(tracking(), next);
});

for (const reason of [Error('original failure'), AbortSignal.abort().reason]) {
  test('A locked ref does not mask ' + reason.name + ' or prevent remaining deletions', async (t) => {
    const { first, second, upstream, refs } = linkedWorktrees(t);
    git(upstream, 'branch', 'candidate');
    await withMergeFetches(first, async (competing) => {
      await competing(target, invoke(first));
      const before = refs();
      const errors = [];
      let locked;
      const attempt = withMergeFetches(
        second,
        async (fetchBranch) => {
          await fetchBranch(target, invoke(second));
          locked = refs().find((ref) => !before.includes(ref));
          const path = git(second, 'rev-parse', '--path-format=absolute', '--git-path', locked.split(' ')[0]);
          writeFileSync(path + '.lock', '');
          await fetchBranch({ ...target, branch: 'candidate' }, invoke(second));
          assert.equal(refs().length, before.length + 2);
          throw reason;
        },
        (error) => errors.push(error)
      );
      await assert.rejects(attempt, (error) => error === reason);
      assert.equal(errors.length, 1);
      assert.ok(errors[0].message.includes(locked.split(' ')[0]));
      assert.deepEqual(refs().sort(), [...before, locked].sort());
    });
  });
}

test('Merge reports a private ref conflict immediately, even alongside a disconnect', async (t) => {
  const { first } = linkedWorktrees(t);
  const connection = deliveryConnection({}, async () => {});
  let calls = 0;
  let ref;
  const conflict = (_, args) => {
    calls++;
    ref = args.at(-1).split(':')[1];
    throw Object.assign(Error('Git fetch failed'), {
      commandOutput: 'fetching ref ' + ref + ' failed: incorrect old value provided\nremote end hung up unexpectedly',
    });
  };
  await withMergeFetches(first, async (refresh) => {
    await assert.rejects(
      connection.read('Git fetch', () => refresh(target, conflict)),
      (error) => {
        assert.ok(error.message.includes(ref));
        assert.match(error.message, /origin\/dev/);
        return true;
      }
    );
  });
  assert.equal(calls, 1);
});

test('Merge stops after bounded connection recovery on a persistent transport failure', async (t) => {
  const { first } = linkedWorktrees(t);
  const waits = [];
  const connection = deliveryConnection({}, async (ms) => waits.push(ms));
  let calls = 0;
  const disconnect = () => {
    calls++;
    throw Object.assign(Error('Git fetch failed'), { commandOutput: 'remote end hung up unexpectedly' });
  };
  await withMergeFetches(first, async (refresh) => {
    await assert.rejects(
      connection.read('Git fetch', () => refresh(target, disconnect)),
      /Connection recovery paused/
    );
  });
  assert.deepEqual(waits, [1000, 2000, 4000]);
  assert.equal(calls, 4);
});
