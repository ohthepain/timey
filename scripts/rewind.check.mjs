import { planDiscard, discardResources } from './factory-ui/flow-discard.mjs';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  readdirSync,
  readlinkSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { factoryGitFixture } from './git-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';

const skills = 'edit-mode fix-issues handoff-issue issue repro-steps setup-local-issues tutorial'.split(' ');
const auth = 'src/server/auth-runtime/node_modules';
const id = '20261113-rewind';
const branch = 'codex/issue-' + id;
process.env.TMPDIR = resolve('.issues/evidence');
mkdirSync(process.env.TMPDIR, { recursive: true });

async function paused(t, links = false) {
  const { root, git } = factoryGitFixture(t, 'rewind-');
  writeFileSync(join(root, '.gitignore'), '.issues/\nnode_modules/\nprivate.txt\n');
  writeFileSync(join(root, 'source'), 'original');
  const target = join(root, '.issues/external');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'keep'), 'unchanged');
  mkdirSync(join(root, '.agents/skills'), { recursive: true });
  if (links) for (const name of skills) symlinkSync(target, join(root, '.agents/skills', name));
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const checkout = join(root, '.issues/issue-work', id);
  git('worktree', 'add', '-b', branch, checkout, 'HEAD');
  writeFileSync(
    join(root, '.issues', id + '.md'),
    `---\nid: ${id}\ntitle: Rewind example\nstate: backlog\ncreated: 2026-11-13T12:00:00Z\n---\n\n## Original request\n\nKeep the request.\n`
  );
  const flows = createIssueFlows({
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  });
  t.after(() => flows.close());
  const issue = flows.selected(id);
  const read = () => flows.read(issue);
  const flow = read();
  flow.workspace = { checkout, branch, base: git('rev-parse', 'HEAD') };
  flow.blocks.find((b) => b.kind === 'work').attempts = [{ id: 'paused', status: 'blocked', summary: 'Interrupted' }];
  await flows.store.save(flow, flow.revision);
  const act = (fields) => flows.action({ issueId: id, revision: read().revision, action: 'discard-work', ...fields });
  return {
    flows,
    issue,
    root,
    checkout,
    target,
    git,
    read,
    preview: () => act({ preview: true }),
    confirm: (basis) => act({ confirmed: true, basis }),
  };
}
function seed(checkout, folder, count, names = []) {
  mkdirSync(join(checkout, folder), { recursive: true });
  for (let i = 0; i < count; i++) {
    const key = join(folder, names[i] ?? 'file-' + i);
    writeFileSync(join(checkout, key), Buffer.from(key + '\0data'));
  }
}
function verify(t, saved, folder, count) {
  const names = readdirSync(join(saved, folder));
  assert.equal(names.length, count);
  for (const name of names) {
    const key = join(folder, name);
    assert.deepEqual(readFileSync(join(saved, key)), Buffer.from(key + '\0data'));
  }
  t.diagnostic(folder + ' byte-identical files ' + names.length);
}
for (const kind of ['tracked links', 'missing receipt', 'combined #645']) {
  test('Rewind to Start with ' + kind, async (t) => {
    const { root, checkout, target, git, preview, confirm, read } = await paused(t, kind !== 'missing receipt');
    const combined = kind === 'combined #645';
    if (kind !== 'tracked links') {
      seed(checkout, 'node_modules', combined ? 37109 : 1);
      seed(checkout, auth, 6);
    }
    if (combined)
      seed(checkout, '.issues', 27, ['conversation.jsonl', 'run.log', 'member.check.mjs', 'ownership-proof.json']);
    assert.equal(
      existsSync(join(git('-C', checkout, 'rev-parse', '--absolute-git-dir'), 'factory-dependencies.json')),
      false
    );
    const review = await preview();
    t.diagnostic(review.blocked || 'Review clear');
    await confirm(review.basis);
    assert.equal(existsSync(checkout), false);
    assert.equal(git('branch', '--list', branch), '');
    assert.equal(read().workspace, undefined);
    assert.ok(read().blocks.every((b) => !b.attempts.length));
    assert.deepEqual(readdirSync(target), ['keep']);
    assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'unchanged');
    if (kind === 'tracked links') return;
    const dir = join(root, '.issues/rewind-recovery');
    const saved = join(dir, readdirSync(dir)[0]);
    verify(t, saved, 'node_modules', combined ? 37109 : 1);
    verify(t, saved, auth, 6);
    if (combined) verify(t, saved, '.issues', 27);
  });
}

test('Rewind protects untracked, replaced, retargeted and index-only skill changes', async (t) => {
  const { checkout, target, git, preview, confirm } = await paused(t, true);
  const refs = git('show-ref');
  const reject = async (name) => {
    const review = await preview();
    assert.ok(review.blocked.includes('.agents/skills/' + name), review.summary);
    await assert.rejects(confirm(review.basis), /Protected files/);
    assert.equal(git('show-ref'), refs);
    assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'unchanged');
  };
  const folder = join(checkout, '.agents/skills');
  const extra = join(folder, 'extra');
  symlinkSync(target, extra);
  await reject('extra');
  assert.equal(readlinkSync(extra), target);
  unlinkSync(extra);

  const key = '.agents/skills/edit-mode';
  const link = join(checkout, key);
  unlinkSync(link);
  writeFileSync(link, target);
  await reject('edit-mode');
  assert.equal(readFileSync(link, 'utf8'), target);

  unlinkSync(link);
  symlinkSync('../another', link);
  await reject('edit-mode');
  assert.equal(readlinkSync(link), '../another');

  git('-C', checkout, 'add', key);
  unlinkSync(link);
  symlinkSync(target, link);
  await reject('edit-mode');
  assert.equal(readlinkSync(link), target);
  assert.equal(git('-C', checkout, 'show', ':' + key), '../another');
});

test('Rewind keeps local changes and identifies each protected path', async (t) => {
  const { checkout, git, preview, confirm } = await paused(t);
  const files = ['private.txt', 'source', 'untracked', 'staged'];
  for (const key of files) writeFileSync(join(checkout, key), 'keep ' + key);
  git('-C', checkout, 'add', 'staged');
  const refs = git('show-ref');
  const review = await preview();
  await assert.rejects(confirm(review.basis), /Protected files/);
  for (const key of files) {
    assert.ok(review.blocked.includes(key), review.summary);
    assert.equal(readFileSync(join(checkout, key), 'utf8'), 'keep ' + key);
  }
  assert.equal(git('-C', checkout, 'show', ':staged'), 'keep staged');
  assert.equal(git('show-ref'), refs);
});

test('Rewind preserves unexpected dependency data and internal package links', async (t) => {
  const { root, checkout, preview, confirm } = await paused(t);
  seed(checkout, 'node_modules', 1, ['my-draft']);
  symlinkSync('my-draft', join(checkout, 'node_modules/link'));
  const review = await preview();
  await confirm(review.basis);
  const parent = join(root, '.issues/rewind-recovery');
  const dir = join(parent, readdirSync(parent)[0], 'node_modules');
  assert.equal(readlinkSync(join(dir, 'link')), 'my-draft');
  assert.equal(readFileSync(join(dir, 'my-draft'), 'utf8'), 'node_modules/my-draft\0data');
});

test('An unsafe recovery location stops removal', async (t) => {
  const { root, checkout, preview, confirm, target, git } = await paused(t);
  seed(checkout, '.issues', 1);
  symlinkSync(target, join(root, '.issues/rewind-recovery'));
  const refs = git('show-ref');
  const review = await preview();
  await assert.rejects(confirm(review.basis), /rewind-recovery/);
  verify(t, checkout, '.issues', 1);
  assert.deepEqual(readdirSync(target), ['keep']);
  assert.equal(git('show-ref'), refs);
});

for (const change of ['same-size edit', 'addition', 'ref']) {
  test('Rewind rejects a late ' + change + ' with unchanged status and HEAD', async (t) => {
    const { checkout, git, preview, confirm } = await paused(t);
    seed(checkout, 'node_modules', 1);
    const state = () => [git('-C', checkout, 'status', '--porcelain'), git('-C', checkout, 'rev-parse', 'HEAD')];
    const initial = state();
    const review = await preview();
    const file = join(checkout, 'node_modules/file-0');
    const before = readFileSync(file);
    if (change === 'same-size edit') writeFileSync(file, Buffer.alloc(before.length, 1));
    if (change === 'addition') writeFileSync(join(checkout, 'node_modules/late'), 'added');
    if (change === 'ref') git('branch', 'late-ref');
    const refs = git('show-ref');
    const after = readFileSync(file);
    assert.equal(before.length, after.length);
    assert.deepEqual(state(), initial);
    await assert.rejects(confirm(review.basis), /rewind plan changed/);
    assert.equal(git('show-ref'), refs);
    assert.deepEqual(readFileSync(file), after);
    if (change === 'addition') assert.equal(readFileSync(join(checkout, 'node_modules/late'), 'utf8'), 'added');
  });
}

test('Rewind rechecks the recovery bytes immediately before removal', async (t) => {
  const { root, checkout, git, flows, issue, read } = await paused(t);
  seed(checkout, '.issues', 1);
  const refs = git('show-ref');
  const flow = read();
  const plan = await planDiscard(flows, issue, flow);
  const parent = join(root, '.issues/rewind-recovery');
  function guard() {
    if (!existsSync(parent)) return;
    const copy = join(parent, readdirSync(parent)[0], '.issues/file-0');
    writeFileSync(copy, Buffer.alloc(readFileSync(copy).length));
  }
  await assert.rejects(
    discardResources(flows, issue, flow, plan, { guard }),
    /Cannot verify recovery of .issues\/file-0/
  );
  verify(t, checkout, '.issues', 1);
  assert.equal(git('show-ref'), refs);
});
