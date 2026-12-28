import { investigationSnapshot, removeInvestigationSnapshot } from './factory-ui/investigation-snapshot.mjs';
import { gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { digest, git } from './factory-ui/common.mjs';
import { investigationLocalEvidence } from './factory-ui/flow-investigation-local-evidence.mjs';

const evidenceFolder = join(process.cwd(), '.issues/evidence');
mkdirSync(evidenceFolder, { recursive: true });
const source = investigationSnapshot(process.cwd(), git(process.cwd(), 'rev-parse', 'HEAD'), evidenceFolder);
const root = source.checkout;
git(root, 'update-ref', 'refs/remotes/origin/replay', source.base);
test.after(() => removeInvestigationSnapshot(source));
const input = {
  candidate: '61e784984',
  base: '0e575a706',
  candidateTree: '3336acd5f3e9c143156d9a6bd614dd05a53ab75b',
  baseTree: 'a69c4f2f73f24bce984e3f144a5b2b5a04e07362',
  fileCount: 211,
};

function state() {
  return [
    git(root, 'rev-parse', 'HEAD', 'HEAD^{tree}'),
    git(root, 'show-ref'),
    git(root, 'worktree', 'list', '--porcelain'),
    git(root, '--no-optional-locks', 'status', '--porcelain'),
    digest(readFileSync(git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'index'))),
    digest(readFileSync(join(root, 'scripts/factory-ui/flow.css'))),
    git(root, 'config', '--local', '--list'),
  ];
}

function checkScope(result, files) {
  const { candidate, base, comparison, prePush, variant } = result;
  assert.equal(result.status, 'completed', result.stage);
  assert.equal(candidate.tree, input.candidateTree);
  assert.equal(base.tree, input.baseTree);
  assert.deepEqual(result.files, files);
  assert.deepEqual(prePush.files, files);
  assert.equal(prePush.tree, (variant ?? candidate).tree);
  assert.equal(prePush.revision, (variant ?? candidate).commit);
  assert.equal(prePush.base, base.commit);
  assert.equal(prePush.checkpoint, 'push');
  assert.deepEqual(prePush.args, comparison.args);
  assert.ok(prePush.args.includes('--no-cache'));
  assert.equal(prePush.environment.TIMEY_FALLOW_WARNINGS, 'error');
  assert.equal(result.fallow, '3.35.0');
  assert.equal(prePush.audit.version, result.fallow);
  assert.equal(prePush.verified, true);
}

test('registered pre-push replay retains strict selector rejection between clean comparisons', async (t) => {
  const before = state();
  const folder = mkdtempSync(join(evidenceFolder, 'matched-'));
  const { TMPDIR } = process.env;
  process.env.TMPDIR = folder;
  t.after(() => {
    if (TMPDIR) process.env.TMPDIR = TMPDIR;
    else delete process.env.TMPDIR;
    assert.deepEqual(state(), before);
    assert.deepEqual(readdirSync(folder), ['factory-investigation-evidence.json']);
  });
  const tools = investigationLocalEvidence(
    { root },
    {
      snapshot: { checkout: root, base: git(root, 'rev-parse', 'HEAD') },
      signal: t.signal,
      issue: { content: 'Replay 61e784984 against 0e575a706' },
      attempt: { id: 'matched' },
      block: {},
    }
  );
  const invoke = (operation, extra = {}) => tools.invoke('factory_fallow_runtime', { ...input, operation, ...extra });
  await assert.rejects(invoke('push'));
  await assert.rejects(invoke('paired', { remote: 'origin' }));
  await assert.rejects(invoke('unused-selector', { path: 'flow.css' }));
  const files = git(root, 'diff', '--name-only', '-z', input.base, input.candidate).split('\0').filter(Boolean);
  assert.equal(files.length, input.fileCount);
  let record;
  for (const operation of ['paired', 'unused-selector', 'paired']) {
    const result = await invoke(operation);
    [record] = tools.retain(folder);
    console.log(record.path, operation, result.stage, result.attribution, result.pushDecision);
    assert.equal(result.status, 'completed', result.stage);
    assert.deepEqual(state(), before);
  }
  const bytes = readFileSync(record.path);
  assert.equal(digest(bytes), record.sha256);
  assert.ok(bytes.length < 4 * 1024 * 1024);
  const runs = JSON.parse(bytes).map((entry) => entry.result);
  assert.equal(new Set(runs.map((run) => run.runId)).size, 3);
  const [first, control, last] = runs;
  for (const run of runs) {
    checkScope(run, files);
    for (const key of [
      'lockfile',
      'configDigest',
      'config',
      'pnpm',
      'node',
      'install',
      'environment',
      'candidate',
      'base',
    ])
      assert.deepEqual(run[key], first[key]);
    for (const attempt of [run.comparison, run.prePush]) {
      const modified = run === control;
      assert.equal(attempt.passed, !modified);
      assert.equal(attempt.audit.attribution.styling_introduced, modified ? 1 : 0);
      const raw = JSON.parse(gunzipSync(Buffer.from(attempt.auditGzipBase64, 'base64')));
      assert.deepEqual(raw.attribution, attempt.audit.attribution);
      const introduced = raw.complexity.styling_findings.filter((f) => f.introduced);
      assert.deepEqual(introduced, attempt.audit.introducedStyling);
      assert.equal(JSON.stringify(raw).includes(control.variant.selector.slice(1)), modified);
      if (modified) {
        assert.equal(introduced.length, 1);
        assert.equal(introduced[0].sub_kind, 'unreferenced-css-class');
        assert.equal(introduced[0].path, control.variant.file);
        assert.equal('.' + introduced[0].value, control.variant.selector);
        assert.match(attempt.reasons.join(' '), /New Fallow findings/);
      }
    }
  }
  assert.deepEqual(first.attribution, last.attribution);
});
