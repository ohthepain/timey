import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { git } from './factory-ui/common.mjs';
import { createSharedIssueClaims } from './factory-ui/shared-issue-claims.mjs';
import { createSharedIssueGit } from './factory-ui/shared-issue-git.mjs';
import { queueClaimPath } from './factory-ui/shared-issue-paths.mjs';

const execute = promisify(execFile);
const issueId = '20261111T165430736-ca3555165563420b';
const ref = 'refs/heads/issue-queue';
const report = '---\nstate: backlog\n---\n';
const claimProgram = `
  import { createSharedIssueClaims } from ${JSON.stringify(new URL('./factory-ui/shared-issue-claims.mjs', import.meta.url).href)};
  const claims = createSharedIssueClaims({ root: process.argv[1] });
  const issueId = process.argv[2];
  const result = process.argv[3] === 'release' ? claims.release(claims.own(issueId)) : claims.acquire(issueId);
  process.stdout.write(JSON.stringify(result));
`;

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'shared-issue-claims-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const remote = join(base, 'remote.git');
  const first = join(base, 'first');
  const second = join(base, 'second');
  git(base, 'init', '-q', '--bare', '-b', 'dev', remote);
  git(base, 'clone', '-q', remote, first);
  writeFileSync(join(first, '.gitignore'), '/.issues/**\n');
  writeFileSync(join(first, 'app.txt'), 'source\n');
  git(first, 'add', '.');
  git(first, '-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', 'commit', '-qm', 'Publish issue');
  git(first, 'push', '-q', 'origin', 'dev');
  const seed = createSharedIssueGit({ root: first }).commit(
    git(first, 'rev-parse', 'HEAD'),
    [[`.issues/${issueId}.md`, report]],
    'Seed metadata'
  );
  git(first, 'push', '-q', 'origin', `${seed}:${ref}`);
  git(base, 'clone', '-q', remote, second);
  return { base, remote, first, second };
}

test('two independent clones cannot both claim the same issue', async (t) => {
  const { first, second } = fixture(t);
  const results = await Promise.allSettled(
    [first, second].map((root) => execute(process.execPath, ['--input-type=module', '-e', claimProgram, root, issueId]))
  );
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const [winner, loser] = results[0].status === 'fulfilled' ? [first, second] : [second, first];
  const owner = createSharedIssueClaims({ root: winner });
  const observer = createSharedIssueClaims({ root: loser });
  const claim = owner.verifyOwn(issueId);
  assert.ok(claim);
  assert.equal(observer.own(issueId), null);
  assert.equal(observer.list().get(issueId).oid, claim.oid);
  assert.equal(observer.readTargetReport(issueId), report);
  assert.throws(() => observer.acquire(issueId), /already claims/);

  assert.equal(owner.release(claim), true);
  assert.equal(observer.list().has(issueId), false);
  const next = observer.acquire(issueId);
  assert.notEqual(next.oid, claim.oid);
  assert.throws(() => owner.release(claim), /does not match/);
  assert.equal(observer.verifyOwn(issueId).oid, next.oid);
});

test('reconciling a stale local claim leaves a replacement remote claim intact', (t) => {
  const { remote, first, second } = fixture(t);
  const owner = createSharedIssueClaims({ root: first });
  const observer = createSharedIssueClaims({ root: second });
  const stale = owner.acquire(issueId);
  const writer = createSharedIssueGit({ root: first });
  const head = writer.fetch();
  writer.push(writer.commit(head, [[queueClaimPath(issueId), null]], 'Reconcile stopped owner'), head);
  const replacement = observer.acquire(issueId);
  assert.equal(owner.verifyOwn(issueId), null);
  assert.equal(owner.release(stale), true);
  assert.equal(owner.own(issueId), null);
  assert.equal(owner.list().get(issueId).oid, replacement.oid);
});

test('interrupted creation and release reconcile the exact remote claim', async (t) => {
  const { base, first, second } = fixture(t);
  const wrapper = join(base, 'git');
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const quotedGit = "'" + realGit.replaceAll("'", "'\\''") + "'";
  writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$3" = push ]; then
  if [ "$TIMEY_TEST_PUSH_FAILURE" = after ]; then
    ${quotedGit} "$@" || exit $?
  fi
  exit 92
fi
exec ${quotedGit} "$@"
`,
    { mode: 0o700 }
  );
  const runWithInterruption = (root, when, operation = 'acquire') =>
    execute(process.execPath, ['--input-type=module', '-e', claimProgram, root, issueId, operation], {
      env: {
        ...process.env,
        PATH: base + ':' + process.env.PATH,
        TIMEY_TEST_PUSH_FAILURE: when,
      },
    });
  const owner = createSharedIssueClaims({ root: first });
  await assert.rejects(runWithInterruption(first, 'before'), /Could not confirm remote claim creation/);
  assert.ok(owner.own(issueId));
  assert.equal(owner.verifyOwn(issueId), null);
  assert.throws(() => owner.acquire(issueId), /already has a claim record/);

  const { stdout } = await runWithInterruption(second, 'after');
  const confirmed = JSON.parse(stdout);
  assert.equal(owner.list().get(issueId).oid, confirmed.oid);
  owner.release(owner.own(issueId));
  assert.equal(owner.list().get(issueId).oid, confirmed.oid);
  await assert.rejects(runWithInterruption(second, 'before', 'release'), /Could not release the remote claim/);
  assert.equal(owner.list().get(issueId).oid, confirmed.oid);
  assert.equal((await runWithInterruption(second, 'after', 'release')).stdout, 'true');
  assert.equal(owner.list().has(issueId), false);
  assert.equal(createSharedIssueClaims({ root: second }).own(issueId), null);
});

test('unrelated claims can race without losing either issue or changing source workspaces', async (t) => {
  const { remote, first, second } = fixture(t);
  const otherId = '20261111T165430737-ca3555165563420c';
  const head = git(first, 'rev-parse', 'HEAD');
  writeFileSync(join(first, 'app.txt'), 'Staged source\n');
  git(first, 'add', 'app.txt');
  writeFileSync(join(first, 'app.txt'), 'Unstaged source\n');
  const index = git(first, 'write-tree');
  const status = git(first, 'status', '--porcelain');
  await Promise.all(
    [first, second].map((root, i) =>
      execute(process.execPath, ['--input-type=module', '-e', claimProgram, root, i ? otherId : issueId])
    )
  );
  const observer = createSharedIssueClaims({ root: second });
  assert.deepEqual([...observer.list().keys()].sort(), [issueId, otherId].sort());
  assert.equal(git(remote, 'for-each-ref', 'refs/heads/claims/'), '');
  assert.equal(git(remote, 'rev-parse', 'dev'), head);
  assert.equal(git(first, 'rev-parse', 'HEAD'), head);
  assert.equal(git(second, 'rev-parse', 'HEAD'), head);
  assert.equal(git(first, 'write-tree'), index);
  assert.equal(git(first, 'status', '--porcelain'), status);
});

test('legacy remote claims block new ownership rather than creating two claim authorities', (t) => {
  const { remote, first } = fixture(t);
  git(remote, 'update-ref', `refs/heads/claims/${issueId}`, git(first, 'rev-parse', 'HEAD'));
  const owner = createSharedIssueClaims({ root: first });
  assert.throws(() => owner.acquire(issueId), /Legacy remote claims remain/);
  assert.equal(owner.own(issueId), null);
  assert.equal(owner.list().size, 0);
});
