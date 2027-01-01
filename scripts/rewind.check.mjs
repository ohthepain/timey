import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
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
