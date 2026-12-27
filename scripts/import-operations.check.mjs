import { requireImportedReport, confirmProjectMerge } from './factory-ui/import-delivery.mjs';
import { branchRepairSource, prepareBranchRepair } from './factory-ui/branch-repair-workspace.mjs';
import { checkCandidate } from './factory-ui/checks.mjs';
import { checkedEvidence } from './issue-delivery-policy.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { git } from './factory-ui/common.mjs';
import { validateProject } from './factory-ui/import-operations.mjs';
import { runWorkVerification, runStackVerification, runBossCompatibility } from './factory-ui/flow-verification.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(import.meta.dirname, '../node_modules/operations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo'),
    home = join(dir, 'installation');
  mkdirSync(join(root, 'app'), { recursive: true });
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Fixture');
  git(root, 'config', 'user.email', 'fixture@example.test');
  writeFileSync(join(root, 'app', 'source'), 'fixture');
  writeFileSync(join(root, '.gitignore'), '.env\napp/generated\n');
  const settings = {
    directory: 'app',
    environment: 'FIXTURE_DATABASE',
    generate: 'touch generated',
    lint: 'test -f source',
    typecheck: 'test -f generated && echo "$FIXTURE_DATABASE"',
    sequence: 'typecheck lint',
    formatWrite: 'exit 1',
  };
  writeFileSync(join(root, 'factory.operations.json'), JSON.stringify(settings));
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture');
  return { root, home, settings };
}

test('setup blocks dependent stages, keeps independent checks, retries cleanly and retains earlier evidence', async (t) => {
  const project = fixture(t);
  const { root, settings } = project;
  const first = await validateProject(project);
  assert.equal(first.status, 'failed');
  assert.equal(first.checks.find((c) => c.name === 'lint').status, 'passed');
  assert.equal(first.checks.find((c) => c.name === 'generate').status, 'blocked');
  writeFileSync(join(root, '.env'), 'FIXTURE_DATABASE=example-private-value');
  const next = await validateProject(project);
  assert.equal(next.status, 'passed');
  assert.deepEqual(
    next.checks.map((c) => c.name),
    ['generate', 'typecheck', 'lint']
  );
  assert.ok(next.gaps.includes('test'));
  assert.ok(!existsSync(join(root, 'app/generated')));
  assert.equal(readFileSync(next.checks[1].log, 'utf8'), '[redacted]\n');
  assert.notEqual(next.input, first.input);
  assert.equal(JSON.parse(readFileSync(first.path)).status, 'failed');
  settings.lint = 'exit 2';
  const failed = await validateProject(project);
  assert.equal(failed.status, 'failed');
  assert.notEqual(next.input, failed.input);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('Work, stack replay and Boss require reviewed operations and verify the candidate revision', async (t) => {
  const project = fixture(t);
  const { root, home, settings } = project;
  writeFileSync(join(root, '.env'), 'FIXTURE_DATABASE=fixture');
  const previous = process.env;
  process.env = { ...previous, FACTORY_IMPORT_HOME: home, FACTORY_IMPORT_ROOT: root };
  t.after(() => {
    process.env = previous;
  });
  const ctx = { signal: new AbortController().signal };
  const checkout = join(home, 'candidate');
  const workspace = { checkout, base: git(root, 'rev-parse', 'HEAD') };
  const run = (fn) => fn(ctx, workspace, home);
  await validateProject(project);
  git(root, 'worktree', 'add', '--detach', checkout, 'HEAD');
  writeFileSync(join(root, 'factory.operations.json'), 'preserved local edits');
  for (const verify of [runWorkVerification, runStackVerification, runBossCompatibility]) {
    const result = await run(verify);
    const [summary] = result.evidence ?? result;
    assert.equal(JSON.parse(readFileSync(summary.path)).revision, workspace.base);
    requireImportedReport([summary], checkout, workspace.base);
  }
  const candidate = await checkCandidate(checkout, workspace.base, home);
  assert.equal(candidate.head, workspace.base);
  assert.ok(checkedEvidence(candidate.summaries, workspace.base, candidate.tree).length);
  assert.throws(
    () => checkedEvidence(candidate.summaries.slice(1), workspace.base, candidate.tree),
    /Full verification/
  );
  await checkRepair(workspace, home, ctx, candidate);
  writeFileSync(join(checkout, 'factory.operations.json'), JSON.stringify({ ...settings, lint: 'true' }));
  await assert.rejects(run(runWorkVerification), /Validate changed/);
});

async function checkRepair({ checkout: source, base }, home, ctx, prior) {
  const checkout = join(home, 'repair');
  const revision = prepareBranchRepair(source, branchRepairSource(source), checkout);
  assert.notEqual(revision, prior.head);
  assert.equal(git(checkout, 'rev-parse', 'HEAD^{tree}'), prior.tree);
  assert.throws(() => checkedEvidence(prior.summaries, base, prior.tree, true, revision), /another commit/);
  const { evidence } = await runWorkVerification(ctx, { checkout, base }, home);
  requireImportedReport(evidence, checkout, base);
  assert.throws(() => requireImportedReport(evidence, source, base), /another candidate/);
  assert.throws(() => requireImportedReport(evidence, checkout, revision), /another candidate/);
  const candidate = { commit: revision, tree: prior.tree };
  assert.throws(
    () => confirmProjectMerge(source, { revision }, { candidate, delivered: { ...candidate, tree: 'changed' } }),
    /target tree/
  );
  writeFileSync(join(checkout, 'app/source'), 'changed');
  await assert.rejects(runWorkVerification(ctx, { checkout, base }, home), /keep it clean/);
}
