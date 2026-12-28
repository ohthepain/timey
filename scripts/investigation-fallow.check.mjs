import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { digest, git } from './factory-ui/common.mjs';
import { investigationLocalEvidence } from './factory-ui/flow-investigation-local-evidence.mjs';
import { investigationSnapshot, removeInvestigationSnapshot } from './factory-ui/investigation-snapshot.mjs';
import { installFrozen } from './factory-ui/investigation-runtime.mjs';
import { runFallowAudit } from './factory-ui/investigation-fallow.mjs';

const evidenceFolder = join(process.cwd(), '.issues/evidence');
mkdirSync(evidenceFolder, { recursive: true });
const source = investigationSnapshot(process.cwd(), git(process.cwd(), 'rev-parse', 'HEAD'), evidenceFolder);
const root = source.checkout;
git(root, 'update-ref', 'refs/remotes/origin/replay', source.base);
test.after(() => removeInvestigationSnapshot(source));
const input = {
  candidate: '5d02f79be63be29cfecea15ef8e7eeaf93185f3f',
  base: 'c8d19ca9e584372af77627869eda5ec47be97d08',
  candidateTree: 'a2fb238f76ce8ed220ae2a4bb059fc567dc2e4f9',
  baseTree: '42ba6bc3b8a98eeb3f989803573c5a309944b23f',
  fileCount: 61,
};
const sourceReport = { issueId: 'source-issue', report: 'Compare 5d02f79b with c8d19ca9' };
const folder = evidenceFolder;
function state() {
  return [
    git(root, 'rev-parse', 'HEAD', 'HEAD^{tree}'),
    git(root, 'worktree', 'list', '--porcelain'),
    git(root, 'show-ref'),
    git(root, '--no-optional-locks', 'status', '--porcelain'),
    digest(readFileSync(git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'index'))),
    git(root, 'config', '--local', '--list'),
  ];
}
function fixture(t, source) {
  const dir = mkdtempSync(join(folder, 'replay-'));
  const before = state();
  const { TMPDIR, PATH } = process.env;
  process.env.TMPDIR = dir;
  t.after(() => {
    process.env.PATH = PATH;
    if (TMPDIR) process.env.TMPDIR = TMPDIR;
    else delete process.env.TMPDIR;
    assert.deepEqual(state(), before);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name !== 'pnpm' && name !== 'pid' && name !== 'source-issue.json'),
      []
    );
    rmSync(dir, { recursive: true, force: true });
  });
  const controller = new AbortController();
  const ctx = {
    snapshot: { checkout: root, base: git(root, 'rev-parse', 'HEAD') },
    issue: source
      ? { source_issue: sourceReport.issueId, content: 'Repeat the comparison.' }
      : { content: '5d02f79b compared with ' + input.base + ' ' + 'f'.repeat(40) },
    attempt: { id: 'historical' },
    block: {},
    signal: controller.signal,
  };
  if (source) {
    const path = join(dir, 'source-issue.json');
    const text = JSON.stringify(source);
    writeFileSync(path, text);
    ctx.sourceIssueEvidence = { path, sha256: digest(text), size: Buffer.byteLength(text) };
  }
  const tools = investigationLocalEvidence({ root }, ctx);
  return { dir, controller, tools, invoke: (args = input) => tools.invoke('factory_fallow_runtime', args) };
}

test('historical replay admits only revisions in the verified source report', async (t) => {
  const source = {
    ...sourceReport,
    attempts: [{ output: git(root, 'rev-parse', 'HEAD') }],
  };
  const { invoke, dir } = fixture(t, source);
  const request = { ...input, fileCount: 60 };
  for (const revisions of [{}, { candidate: '5d02f79b', base: 'c8d19ca9' }]) {
    const result = await invoke({ ...request, ...revisions });
    console.log(result.stage, result.files?.length);
    assert.equal(result.stage, 'verify nonempty source scope and recorded file count');
    assert.equal(result.files.length, 61);
    assert.equal(result.status, 'unverified');
  }
  const history = await invoke({ candidate: source.attempts[0].output, base: input.base, fileCount: 1 });
  assert.match(history.stage, /mismatched candidate/);
  writeFileSync(join(dir, 'source-issue.json'), JSON.stringify(source).replace('Compare', 'Against'));
  assert.match((await invoke(request)).stage, /mismatched candidate/);
});

test('historical replay rejects a verified report from a different source issue', async (t) => {
  const { invoke } = fixture(t, { ...sourceReport, issueId: 'unrelated' });
  const result = await invoke({ ...input, fileCount: 60 });
  assert.equal(result.stage, 'missing, unrecorded or mismatched candidate');
});

test('historical #385 comparison retains two independent strict decisions', async (t) => {
  const { tools, invoke, dir } = fixture(t, sourceReport);
  for (let i = 0; i < 2; i++) {
    const result = await invoke();
    console.log(result.stage, result.attribution, result.passed, result.reasons);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    assert.equal(result.fallow, '3.35.0');
    assert.equal(result.files.length, 61);
    assert.deepEqual(readdirSync(dir), ['source-issue.json']);
  }
  const [record] = tools.retain(folder);
  const bytes = readFileSync(record.path);
  assert.equal(record.sha256, digest(bytes));
  const runs = JSON.parse(bytes);
  assert.equal(runs.length, 2);
  for (const { result } of runs) {
    console.log('baseline', result.baseline.audit.changed_files_count, result.baseline.audit.attribution);
    assert.ok(result.worktrees.some(({ operation, exit }) => operation === 'add' && exit === 0));
    assert.equal(result.attribution.styling_inherited + result.attribution.styling_introduced, 130);
    assert.equal(result.baseline.audit.changed_files_count, 61);
    assert.equal(result.comparison.audit.base_ref, input.base);
    assert.equal(result.comparison.audit.changed_files_count, 61);
  }
});

test('missing, mismatched and unrecorded evidence cannot select the current checkout', async (t) => {
  const { invoke } = fixture(t);
  await assert.rejects(invoke({ candidate: input.candidate }));
  await assert.rejects(invoke({ ...input, command: 'whoami' }));
  for (const change of [
    { candidate: git(root, 'rev-parse', 'HEAD') },
    { base: 'f'.repeat(40) },
    { candidateTree: input.baseTree },
    { baseTree: input.candidateTree },
    { fileCount: 60 },
  ]) {
    const result = await invoke({ ...input, ...change });
    assert.equal(result.status, 'unverified');
    assert.match(result.stage, /candidate|base|file count/);
  }
});

test('strict verifier rejects a new unused export in a disposable control', async (t) => {
  const {
    dir,
    controller: { signal },
  } = fixture(t);
  const { checkout } = investigationSnapshot(root, input.candidate, dir);
  try {
    await installFrozen(checkout, signal, dir);
    const file = 'scripts/factory-ui/common.mjs';
    writeFileSync(join(checkout, file), '\nexport const unusedInvestigationControl = 42;\n', { flag: 'a' });
    git(checkout, 'add', file);
    const result = await runFallowAudit(
      checkout,
      signal,
      dir,
      join(checkout, 'node_modules/.bin/fallow'),
      input.candidate,
      [file]
    );
    writeFileSync(join(folder, 'control.json'), JSON.stringify(result));
    console.log(result.reasons, result.audit?.attribution);
    assert.equal(result.passed, false);
    assert.ok(result.audit.attribution.dead_code_introduced > 0);
    assert.match(JSON.stringify(result.audit.dead_code), /unusedInvestigationControl/);
  } finally {
    for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
  }
});

for (const mode of ['failure', 'cancellation', 'timeout']) {
  test(mode + ' cleans up historical worktrees and installer', async (t) => {
    const { dir, controller, invoke } = fixture(t);
    process.env.PATH = dir + ':' + process.env.PATH;
    writeFileSync(
      join(dir, 'pnpm'),
      `#!/bin/sh
if [ "$1" = store ]; then echo "$TMPDIR/store/v11"; exit 0; fi
echo $$ > "${dir}/pid"
${mode === 'failure' ? 'exit 1' : 'exec sleep 120'}
`,
      { mode: 0o755 }
    );
    if (mode === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = invoke();
    for (let i = 0; i < 300 && !existsSync(join(dir, 'pid')); i++) await sleep(25);
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    if (mode === 'cancellation') {
      controller.abort();
      await assert.rejects(pending, { name: 'AbortError' });
    } else {
      if (mode === 'timeout') t.mock.timers.tick(15 * 60_000);
      const result = await pending;
      assert.equal(result.status, 'unverified');
      if (mode === 'timeout') assert.match(result.stage, /timed out/);
      else assert.equal(result.exit, 1);
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
}
