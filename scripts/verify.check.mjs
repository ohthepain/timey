import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { gitFixture } from './git-fixture.mjs';
import { retainBrowserEvidence } from './verify-browser-evidence.mjs';
import { fallowAuditScope } from './verify-scope.mjs';
import { normalizeFocusedTests } from './verify-merge-checks.mjs';
import { validateSummary } from './factory-ui/checks.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { runStackVerification } from './factory-ui/flow-verification.mjs';
import { digest } from './factory-ui/common.mjs';
import { flowBrowserSmokeArgs, flowBrowserSmokeCases } from './browser-scenario-policy.mjs';
import { ciSuites, flowSuiteParts, requiredCiSuites } from './verify-ci-suites.mjs';
import { assembleCIEvidence } from './verify-ci-evidence.mjs';
import { viteResults } from './verify-test-results.mjs';
import { parse } from 'yaml';

test('Vitest results retain a stable suite path when the checkout is reached through an alias', (t) => {
  const { root } = gitFixture(t, 'vite-test-path-');
  const source = join(root, 'export');
  const alias = join(root, 'alias');
  mkdirSync(source);
  symlinkSync(source, alias, 'dir');
  writeFileSync(
    join(root, 'vitest-results.json'),
    JSON.stringify({
      testResults: [
        {
          name: join(realpathSync(source), 'app.test.ts'),
          assertionResults: [{ fullName: 'returns the saved case', status: 'failed' }],
        },
      ],
    })
  );
  assert.deepEqual(viteResults(root, alias), [
    {
      id: 'app.test.ts:returns the saved case',
      suite: 'app.test.ts',
      name: 'returns the saved case',
      status: 'failed',
    },
  ]);
});

test('focused test validation accepts supported commands and rejects aggregate or shell syntax', () => {
  const command = ['node', '--test', 'scripts/one.check.mjs'];
  assert.deepEqual(normalizeFocusedTests([command, command]), [command]);
  const pattern = 'Discuss sends and drains queued prompts over HTTP';
  const testFile = 'scripts/factory-server-control.check.mjs';
  const joined = ['node', '--test', '--test-name-pattern=' + pattern, testFile];
  const separated = ['node', '--test', '--test-name-pattern', pattern, testFile];
  assert.deepEqual(normalizeFocusedTests([separated, joined]), [joined]);
  const browser = ['node', 'scripts/factory-project-account-browser.mjs'];
  assert.deepEqual(normalizeFocusedTests([browser]), [browser]);
  const scenarios = [
    'node',
    'scripts/flow-browser.mjs',
    '--project-discuss',
    '--project-issues',
    '--local-notes',
    '--issue-status-folders',
  ];
  assert.deepEqual(normalizeFocusedTests([scenarios]), [scenarios]);
  for (const invalid of [
    ['sh', '-c', 'test'],
    ['pnpm', 'run', 'test:factory'],
    ['node', '--test', 'scripts/a.check.mjs', '--import', 'other.mjs'],
    ['node', '--test', 'scripts/a.check.mjs', '--test-name-pattern'],
    ['node', '--test', '--test-name-pattern', 'scripts/a.check.mjs'],
    ['node', 'scripts/other-browser.mjs', '--all'],
    ['node', 'scripts/factory-browser.mjs'],
    ['node', 'scripts/flow-browser.mjs'],
    ['node', 'scripts/flow-browser.mjs', '--project-discuss', 'scripts/other.mjs'],
    ['node', 'scripts/flow-browser.mjs', '--project-discuss', '--import=other.mjs'],
    ['node', 'scripts/../other-browser.mjs'],
  ])
    assert.throws(() => normalizeFocusedTests([invalid]), /Record focused test commands/);
});

test('focused test validation preserves the recorded Node pattern and standalone browser check', () => {
  const commands = [
    [
      'node',
      '--test',
      '--test-name-pattern=capture retains the chosen grilling skill|capture saves independent Grill',
      'scripts/factory-capture.check.mjs',
    ],
    ['node', 'scripts/factory-project-account-browser.mjs'],
    ['pnpm', 'run', 'test:pr-repair:control'],
    ['pnpm', 'exec', 'vp', 'test', 'run', 'src/example.test.ts'],
  ];
  assert.deepEqual(normalizeFocusedTests(commands), commands);
});

test('repair-first accepts a Flow CI part with a scenario and rejects a whole part', () => {
  const command = ['node', 'scripts/flow-browser.mjs', '--ci-part=2'];
  const focused = [...command, '--publish-preview'];
  assert.deepEqual(normalizeFocusedTests([focused]), [focused]);
  assert.throws(() => normalizeFocusedTests([command]), /Provide at least one Flow browser scenario flag/);
  assert.throws(() => normalizeFocusedTests([[...focused, '--ci-part=1']]), /Select at most one Flow browser CI part/);
});

test('focused test validation identifies the exact rejected argument and rule', () => {
  const valid = ['node', '--test', 'scripts/one.check.mjs'];
  const rejected = [
    [['sh', '-c', 'test'], 'argument 1 "sh". Use node or pnpm as the command.'],
    [
      ['node', '--test', '--import', 'scripts/one.check.mjs'],
      'argument 3 "--import". Use a local JavaScript test file or --test-name-pattern=<pattern>.',
    ],
    [
      ['node', '--test', '--test-name-pattern=sample'],
      'argument 4 is missing. Provide at least one local JavaScript test file.',
    ],
    [
      ['node', 'scripts/flow-browser.mjs', '--project-discuss', '--import=other.mjs'],
      'argument 4 "--import=other.mjs". Use a registered Flow browser scenario or CI-part flag, or --reverse-fixture-scenarios.',
    ],
    [
      ['node', 'scripts/flow-browser.mjs', '--bogus'],
      'argument 3 "--bogus". Use a registered Flow browser scenario or CI-part flag, or --reverse-fixture-scenarios.',
    ],
    [
      ['node', 'scripts/flow-browser.mjs', '--reverse-fixture-scenarios'],
      'argument 4 is missing. Provide at least one Flow browser scenario flag.',
    ],
    [
      ['node', 'scripts/factory-project-account-browser.mjs', '--all'],
      'argument 3 "--all". Standalone browser checks take no arguments.',
    ],
    [
      ['pnpm', 'run', 'test:factory'],
      'argument 3 "test:factory". Aggregate suites are reserved for full verification.',
    ],
    [
      ['pnpm', 'exec', 'vp test run', 'src/example.test.ts'],
      'argument 3 "vp test run". Use the literal argument "vp" here.',
    ],
    [
      ['node', '--test', 'scripts/one\n.check.mjs'],
      'argument 3 "scripts/one\\n.check.mjs". Arguments cannot contain line breaks or NUL characters.',
    ],
  ];
  for (const [command, diagnostic] of rejected) {
    assert.throws(() => normalizeFocusedTests([valid, command]), {
      message: `Record focused test commands as argument arrays. Command 2, ${diagnostic}`,
    });
  }
});

test('browser evidence retains declared proof with valid hashes and excludes nested Git repositories', (t) => {
  const { root } = gitFixture(t, 'verify-browser-evidence-');
  const output = join(root, 'browser-output');
  const repository = join(output, 'flow/project');
  mkdirSync(repository, { recursive: true });
  execFileSync('git', ['init', '-q', repository]);
  const object = execFileSync('git', ['-C', repository, 'hash-object', '-w', '--stdin'], { input: 'fixture only' })
    .toString()
    .trim();
  const objectPath = join(repository, '.git/objects', object.slice(0, 2), object.slice(2));
  assert.ok(readFileSync(objectPath).length);
  const screenshot = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=',
    'base64'
  );
  const declared = {
    'queue.png': screenshot,
    'results.json': '{"passed":true}',
    'flow/project-discuss-styles.json': '{"messageBorderWidth":"0px"}',
    'flow/project-discuss.png': screenshot,
    'flow/close-feature-proof.json': '{"receipt":{"path":"close-proof-delivery-exact.json"}}',
    'flow/close-proof-delivery-exact.json': '{"log":{"path":"close-proof-merge.log"}}',
    'flow/close-proof-merge.log': 'Retained fixture replay.',
  };
  for (const [file, bytes] of Object.entries(declared)) writeFileSync(join(output, file), bytes);
  writeFileSync(join(repository, 'fixture.png'), screenshot);
  writeFileSync(join(output, 'flow/fixture-state.json'), '{"temporary":true}');
  symlinkSync(objectPath, join(output, 'flow/internal.png'));
  const retained = join(root, '.issues/evidence/browser');
  const linkedOutput = join(root, 'symlinked-output');
  symlinkSync(output, linkedOutput, 'dir');
  assert.deepEqual(retainBrowserEvidence(linkedOutput, retained), []);
  const artifacts = retainBrowserEvidence(output, retained);
  rmSync(repository, { recursive: true });
  const files = Object.fromEntries(artifacts.map(({ path, sha256 }) => [relative(retained, path), sha256]));
  assert.deepEqual(files, Object.fromEntries(Object.entries(declared).map(([file, bytes]) => [file, digest(bytes)])));
  const retainedFiles = readdirSync(retained, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(retained, join(entry.parentPath, entry.name)))
    .sort();
  assert.deepEqual(retainedFiles, Object.keys(declared).sort());

  const log = join(root, '.issues/evidence/browser.log');
  writeFileSync(log, 'PASS browser scenario: proof collection fixture\n');
  const browser = { name: 'browser', passed: true, exit: 0, log, artifacts };
  const summary = { base: 'base', snapshot_tree: 'tree', passed: true, checks: [browser] };
  validateSummary(summary, 'base', 'tree');
  t.diagnostic(JSON.stringify({ retained: files, nestedGitObject: object, evidenceValidation: 'passed' }));
  writeFileSync(artifacts[0].path, 'tampered proof');
  assert.throws(() => validateSummary(summary, 'base', 'tree'), /Browser evidence changed/);
});

void test('CI starts all Factory shards alongside early checks and requires every suite to pass', () => {
  const { concurrency, jobs } = parse(readFileSync('.github/workflows/test.yml', 'utf8'));
  assert.deepEqual(jobs.early.needs, ['repair-plan', 'repair']);
  assert.equal(jobs['repair-plan'].if, jobs.early.if);
  assert.equal(jobs.repair.needs, 'repair-plan');
  assert.equal(jobs.repair.strategy['fail-fast'], false);
  assert.equal(jobs.repair.strategy.matrix.include, '${{ fromJSON(needs.repair-plan.outputs.shards) }}');
  assert.ok(
    jobs.repair.steps.some(({ run }) =>
      run?.includes('node scripts/pr-repair-tests.mjs --base "$AUDIT_BASE" --ci-shard "$SHARD"')
    )
  );
  assert.deepEqual(jobs.test.needs, requiredCiSuites);
  assert.deepEqual(jobs.coverage.needs, jobs.test.needs);
  assert.equal(jobs.coverage['continue-on-error'], true);
  assert.ok(jobs.coverage.steps.some((step) => step.name === 'Report test coverage'));
  assert.ok(!jobs.test.steps.some((step) => step.name === 'Report test coverage'));
  const regression = parse(readFileSync('.github/workflows/flow-browser-regression.yml', 'utf8'));
  assert.deepEqual(regression.on, { push: { branches: ['dev'] }, workflow_dispatch: null });
  assert.deepEqual(jobs['deploy-staging'].needs, ['test', 'terraform']);
  const strategy = regression.jobs.browser.strategy;
  assert.equal(strategy['fail-fast'], false);
  assert.deepEqual(
    strategy.matrix.suite,
    flowSuiteParts.map(([suite]) => suite)
  );
  for (const [suite] of flowSuiteParts) assert.equal(jobs[suite], undefined);
  assert.equal(jobs.test.if, 'always()');
  assert.match(concurrency.group, /github\.event\.pull_request\.head\.sha/);
  const steps = jobs.test.steps.map(({ name }) => name);
  const gate = steps.indexOf('Require all suites to pass');
  assert.ok(gate >= 0 && gate < steps.indexOf('Download suite evidence'));
  assert.equal(jobs.test.steps.find(({ name }) => name === 'Preserve verification evidence').if, undefined);
  assert.match(jobs.early.if, /BOSS_BATCH_APP_LOGIN/);
  const later = requiredCiSuites.filter((id) => jobs[id].needs === 'non-browser-app');
  assert.deepEqual(later, ['non-browser-6', 'non-browser-8', 'flow-browser-smoke', 'timey-browser']);
  assert.equal(jobs['non-browser-app'].needs, undefined);
  assert.equal(jobs.terraform.needs, undefined);
  assert.equal(jobs.terraform.if, jobs.early.if);
  for (const suite of requiredCiSuites) {
    const { name } = ciSuites[suite];
    const inputs = jobs[suite].steps.at(-1).with;
    assert.equal(jobs[suite].name, name);
    if (suite !== 'early' && !later.includes(suite)) assert.equal(jobs[suite].needs, undefined);
    assert.equal(
      jobs[suite].if,
      later.includes(suite) ? "${{ !cancelled() && needs.non-browser-app.result != 'skipped' }}" : jobs.early.if
    );
    assert.equal(inputs.suite === '${{ github.job }}' ? suite : inputs.suite, suite);
    assert.equal(inputs.base, '${{ env.AUDIT_BASE }}');
    assert.match(jobs[suite].outputs['artifact-id'], /steps\.verify\.outputs\.artifact-id/);
  }
});

const factorySuites = requiredCiSuites.filter((suite) => ciSuites[suite].checks.includes('factory'));

void test('Factory shards partition the full Node suite exactly once', () => {
  assert.ok(factorySuites.length > 0);
  assert.deepEqual(
    factorySuites.map((suite) => ciSuites[suite].factoryShard),
    factorySuites.map((_, index) => index + 1 + '/' + factorySuites.length)
  );
});

void test('CI passes repair coverage only to the early audit when coverage exists', (t) => {
  const { root } = gitFixture(t, 'ci-coverage-');
  const coverage = join(root, '.issues/repair-first-coverage');
  const action = parse(readFileSync('.github/actions/verify-suite/action.yml', 'utf8'));
  const verify = action.runs.steps.find(({ name }) => name === 'Verify snapshot');
  assert.equal(Object.hasOwn(verify.env, 'FALLOW_COVERAGE'), false);
  assert.equal(Object.hasOwn(verify.env, 'FALLOW_COVERAGE_ROOT'), false);
  const run = (suite) =>
    execFileSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-c',
        'node() { printf "%s\\n" "${FALLOW_COVERAGE:-}" "${FALLOW_COVERAGE_ROOT:-}" "$@"; }\n' + verify.run,
      ],
      { encoding: 'utf8', env: { GITHUB_WORKSPACE: root, AUDIT_BASE: 'test-base', VERIFY_SUITE: suite } }
    ).split('\n');
  const command = (suite) => ['scripts/verify.mjs', '--base', 'test-base', '--ci-suite', suite, ''];
  assert.deepEqual(run('early'), ['', '', ...command('early')]);
  mkdirSync(coverage, { recursive: true });
  assert.deepEqual(run('early'), [coverage, root, ...command('early')]);
  for (const suite of Object.keys(ciSuites).filter((suite) => suite !== 'early'))
    assert.deepEqual(run(suite), ['', '', ...command(suite)]);
});

function writeCISuite(folder, suite, candidate, smokeCases = flowBrowserSmokeCases) {
  const runner = '/github/workspace/.issues/evidence';
  const checks = ciSuites[suite].checks.map((name) => {
    const log = suite + '-' + name + '.log';
    const outputs = {
      browser: 'PASS browser scenario: smoke fixture',
      'timey-browser': 'PASS Timey fixture',
    };
    writeFileSync(join(folder, log), outputs[name] ?? (name === 'factory' ? suite + ' ℹ tests 1' : 'passed'));
    const check = { name, passed: true, exit: 0, log: runner + '/' + log };
    if (outputs[name]) {
      const timey = name === 'timey-browser';
      const file = timey ? 'timey-factory-return.json' : 'smoke/flow/results.json';
      const { revision, tree } = candidate;
      const proof = JSON.stringify(
        timey
          ? { revision, tree }
          : {
              candidate: { revision, tree },
              command: ['node', ...flowBrowserSmokeArgs],
              passed: true,
              results: smokeCases.map((name) => ({ name, passed: true })),
            }
      );
      check.artifacts = [writeCIBrowserArtifact(folder, runner, file, proof)];
    }
    return check;
  });
  writeFileSync(
    join(folder, suite + '-summary.json'),
    JSON.stringify({
      checkpoint: 'ci-suite',
      ciSuite: suite,
      passed: true,
      base: candidate.base,
      revision: candidate.revision,
      snapshot_tree: candidate.tree,
      changed_files: [],
      phases: [],
      checks,
    })
  );
}

function writeCIBrowserArtifact(folder, runner, file, proof) {
  mkdirSync(dirname(join(folder, file)), { recursive: true });
  writeFileSync(join(folder, file), proof);
  const artifact = { path: runner + '/' + file, sha256: digest(proof) };
  if (file === 'smoke/flow/results.json') {
    const index = 'smoke/flow/attachment-gaps.json';
    const gaps = JSON.stringify({ kind: 'proof-attachments', version: 1, attachments: [], gaps: [] });
    writeFileSync(join(folder, index), gaps);
    artifact.attachmentIndex = { path: runner + '/' + index, sha256: digest(gaps) };
  }
  return artifact;
}

void test('CI assembles passing evidence across rerun jobs only for one exact snapshot', (t) => {
  const { root } = gitFixture(t, 'ci-suites-');
  const candidate = { revision: 'same Actions checkout', tree: 'same exact tree', base: 'same base' };
  const suites = [...requiredCiSuites];
  const last = suites.pop();
  for (const suite of suites) writeCISuite(root, suite, candidate);
  assert.throws(() => assembleCIEvidence(root, candidate), /one report for CI suite timey-browser/);
  writeCISuite(root, last, { ...candidate, revision: 'different checkout' });
  assert.throws(() => assembleCIEvidence(root, candidate), /exact candidate/);
  writeCISuite(root, last, candidate);
  writeFileSync(join(root, 'timey-factory-return.json'), 'altered browser proof');
  assert.throws(() => assembleCIEvidence(root, candidate), /artifact changed/);
  writeCISuite(root, last, candidate);
  writeCISuite(root, 'flow-browser-smoke', candidate, flowBrowserSmokeCases.slice(1));
  assert.throws(() => assembleCIEvidence(root, candidate), /every passing scenario/);
  writeCISuite(root, 'flow-browser-smoke', candidate);
  const index = join(root, 'smoke/flow/attachment-gaps.json');
  writeFileSync(index, 'altered attachment index');
  assert.throws(() => assembleCIEvidence(root, candidate), /artifact changed/);
  writeCISuite(root, 'flow-browser-smoke', candidate);
  const summary = JSON.parse(readFileSync(assembleCIEvidence(root, candidate), 'utf8'));
  assert.equal(summary.checkpoint, 'verification');
  assert.equal(summary.passed, true);
  const browser = summary.checks.find(({ name }) => name === 'browser');
  assert.equal(readFileSync(browser.log, 'utf8'), 'PASS browser scenario: smoke fixture');
  assert.equal(browser.artifacts.length, 1);
  assert.ok(browser.artifacts.every(({ path, sha256 }) => sha256 === digest(readFileSync(path))));
  assert.deepEqual(browser.artifacts[0].attachmentIndex, {
    path: realpathSync(index),
    sha256: digest(readFileSync(index)),
  });
  const factory = summary.checks.find(({ name }) => name === 'factory');
  assert.equal(readFileSync(factory.log, 'utf8'), factorySuites.map((suite) => suite + ' ℹ tests 1').join('\n'));
});

test('a hung verification command reports its deadline as a timeout', async (t) => {
  const { root } = gitFixture(t, 'merge-timeout-');
  const { runVerificationProcess } = await import('./verify-process.mjs');
  const result = await runVerificationProcess(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'],
    { cwd: root, timeoutMs: 150 },
    join(root, 'timeout.log')
  );
  assert.equal(result.timedOut, true);
  assert.match(result.error, /timed out.*setInterval/);
});

test('fallow audit scope narrows to one path', () => {
  assert.equal(fallowAuditScope(['scripts/factory-ui/http.mjs']), 'scripts/factory-ui/http.mjs');
  assert.equal(
    fallowAuditScope(['scripts/factory-ui/http.mjs', 'scripts/factory-ui/lifecycle-stop.mjs']),
    'scripts/factory-ui'
  );
  assert.equal(fallowAuditScope(['index.js', 'new-dead.js']), '.');
  assert.equal(fallowAuditScope(['docs/agents/factory-ui.md', 'scripts/a.mjs']), '.');
});

test('staged audit sees the index even when unstaged changes hide an unused file', (t) => {
  const { root, git } = auditFixture(t);
  writeFileSync(join(root, 'extra.js'), 'export const extra = 42;\n');
  git('add', 'extra.js');
  writeFileSync(join(root, 'index.js'), 'import { extra } from "./extra.js";\nconsole.log(extra);\n');
  const before = git('diff', '--binary', 'HEAD');
  const script = resolve('scripts/verify.mjs');
  const staged = spawnSync(process.execPath, [script, '--staged', '--audit-only'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TIMEY_FALLOW_ENFORCE: '1' },
  });
  assert.equal(staged.status, 1, staged.stdout + staged.stderr);
  assert.match(staged.stdout, /FAIL fallow/);
  const working = spawnSync(process.execPath, [script, '--audit-only'], { cwd: root, encoding: 'utf8' });
  assert.equal(working.status, 0, working.stdout + working.stderr);
  assert.equal(git('diff', '--binary', 'HEAD'), before, 'audit must not modify the original index or worktree');
});

function copySourceSeparation(root) {
  mkdirSync(join(root, 'scripts/factory-ui'), { recursive: true });
  for (const name of [
    'source-issue-separation.mjs',
    'shared-issue-config.mjs',
    'project-git-settings.mjs',
    'folder-document.mjs',
    'git-connection.mjs',
    'common.mjs',
    'project-env.mjs',
    'diagnostic-activity.mjs',
    'server-cpu.mjs',
    'codex-issue-usage.mjs',
  ])
    writeFileSync(join(root, 'scripts/factory-ui', name), readFileSync(join('scripts/factory-ui', name)));
  mkdirSync(join(root, 'src/server'), { recursive: true });
  const diagnostics = 'src/server/local-diagnostics-db.mjs';
  writeFileSync(join(root, diagnostics), readFileSync(diagnostics));
}

test('staged formatter checks issue reports from an in-repository snapshot', (t) => {
  const { root, git } = gitFixture(t, 'format-staged-');
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, '.issues'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'format-staged-fixture', private: true }));
  writeFileSync(join(root, 'scripts/format-staged.mjs'), readFileSync(resolve('scripts/format-staged.mjs')));
  copySourceSeparation(root);
  writeFileSync(join(root, '.prettierignore'), '');
  writeFileSync(join(root, '.issues/report.md'), '# A staged report  \n');
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  git('add', '.prettierignore', '.issues/report.md');
  const result = spawnSync(process.execPath, ['scripts/format-staged.mjs'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /report\.md/);
  assert.deepEqual(
    readdirSync(root).filter((name) => name.startsWith('.timey-format-staged-')),
    []
  );
  git('reset', '-q', '--', '.issues/report.md');
  mkdirSync(join(root, '.issues/closed'), { recursive: true });
  mkdirSync(join(root, '.issues/archive'), { recursive: true });
  const closed = '.issues/closed/20261116-closed.md';
  const archived = '.issues/archive/20261116-archived.md';
  writeFileSync(join(root, closed), '# Closed report  \n');
  writeFileSync(join(root, archived), '# Archived report  \n');
  git('add', '--', closed, archived);
  const unstaged = '# Archived report  \n\nUnstaged text.\n';
  writeFileSync(join(root, archived), unstaged);
  const formatted = spawnSync(process.execPath, ['scripts/format-staged.mjs'], { cwd: root, encoding: 'utf8' });
  assert.equal(formatted.status, 0, formatted.stdout + formatted.stderr);
  assert.equal(git('show', ':' + closed), '# Closed report');
  assert.equal(git('show', ':' + archived), '# Archived report');
  assert.equal(readFileSync(join(root, closed), 'utf8'), '# Closed report\n');
  assert.equal(readFileSync(join(root, archived), 'utf8'), unstaged);
});

function auditFixture(t, extraFiles = {}) {
  const { root, git } = gitFixture(t, 'audit-checkpoint-');
  writeFileSync(join(root, '.gitignore'), 'node_modules\n.issues/\n');
  writeFileSync(join(root, '.prettierignore'), '');
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'verifyDepsBeforeRun: false\n');
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'checkpoint-fixture',
      type: 'module',
      main: 'index.js',
      scripts: { 'audit:staged': 'node scripts/verify.mjs --staged --audit-only' },
    })
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), readFileSync('pnpm-lock.yaml'));
  writeFileSync(join(root, '.fallowrc.json'), '{"entry":["index.js","scripts/**/*.mjs"]}\n');
  mkdirSync(join(root, 'scripts'));
  copySourceSeparation(root);
  for (const name of [
    'format-staged.mjs',
    'format-files.mjs',
    'verify.mjs',
    'factory-ui/cleanup-output.mjs',
    'verify-browser-evidence.mjs',
    'verify-ci-suites.mjs',
    'verify-scope.mjs',
    'verify-process.mjs',
    'verify-test-results.mjs',
    'node-test-reporter-options.mjs',
    'verify-work-sharing.mjs',
    'verify-work-merge.mjs',
    'verify-merge-checks.mjs',
    'browser-scenario-policy.mjs',
    'verify-preflight.mjs',
    'audit-result.mjs',
  ])
    writeFileSync(join(root, 'scripts', name), readFileSync(join('scripts', name)));
  writeFileSync(join(root, 'index.js'), 'console.log("baseline");\n');
  for (const [name, content] of Object.entries(extraFiles)) writeFileSync(join(root, name), content);
  git('add', '.');
  git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'baseline');
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  const run = (...args) =>
    spawnSync(process.execPath, [resolve('scripts/verify.mjs'), '--audit-only', ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, TIMEY_FALLOW_ENFORCE: '1' },
    });
  return { root, git, run };
}

function auditSummary(root) {
  const evidence = join(root, '.issues/evidence');
  const name = readdirSync(evidence)
    .filter((entry) => entry.endsWith('-summary.json'))
    .sort()
    .at(-1);
  return JSON.parse(readFileSync(join(evidence, name), 'utf8'));
}

test('staged audit names an unstaged lockfile', (t) => {
  const { root, git } = auditFixture(t);
  git('rm', '--cached', '-q', '--', 'pnpm-lock.yaml');
  const result = spawnSync(process.execPath, [resolve('scripts/verify.mjs'), '--staged', '--audit-only'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pnpm-lock.yaml is not staged/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /ENOENT/);
});

test('real empty working and index snapshots record no unrelated analysis', (t) => {
  const { root, run } = auditFixture(t);
  const working = run('--step', '--base', 'HEAD');
  assert.equal(working.status, 0, working.stdout + working.stderr);
  assert.ok(auditSummary(root).checks[0].command.includes('--no-cache'));
  assert.deepEqual(auditSummary(root).changed_files, []);
  assert.equal(auditSummary(root).checks[0].scope, 'empty');
  assert.ok(auditSummary(root).checks[0].limitations.some((entry) => entry.kind === 'empty-source-diff'));
  writeFileSync(join(root, 'untracked.js'), 'export const untracked = 1;\n');
  const staged = run('--staged');
  assert.equal(staged.status, 0, staged.stdout + staged.stderr);
  assert.deepEqual(auditSummary(root).changed_files, [], 'index scope must exclude unstaged additions');
  const nonempty = run('--step', '--base', 'HEAD');
  assert.equal(nonempty.status, 1, nonempty.stdout + nonempty.stderr);
  assert.deepEqual(auditSummary(root).changed_files, ['untracked.js']);
  assert.equal(auditSummary(root).checks[0].scope, 'changed-files');
});

test('a compact tool report cannot hide exported untracked additions or deletions', (t) => {
  const { root, git } = auditFixture(t);
  const { root: tools } = gitFixture(t, 'audit-compact-command-');
  const compact = {
    kind: 'audit',
    schema_version: 13,
    version: '3.35.0',
    verdict: 'pass',
    changed_files_count: 0,
    attribution: { gate: 'all' },
    summary: { dead_code_issues: 0, complexity_findings: 0, duplication_clone_groups: 0 },
  };
  const fallowCommand = join(tools, 'fallow');
  writeFileSync(fallowCommand, '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(JSON.stringify(compact)) + ');\n', {
    mode: 0o755,
  });
  const run = (mode = '--step') =>
    spawnSync(process.execPath, [resolve('scripts/verify.mjs'), mode, '--audit-only', '--base', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, TIMEY_FALLOW_COMMAND: fallowCommand, TIMEY_FALLOW_ENFORCE: '1' },
    });
  assert.equal(run().status, 0, 'independently empty export permits the pinned compact fixture report');
  writeFileSync(join(root, 'new.js'), 'console.log("untracked");\n');
  assert.equal(run().status, 1, 'tool count zero cannot override the staged export diff');
  assert.deepEqual(auditSummary(root).changed_files, ['new.js']);
  assert.ok(auditSummary(root).checks[0].reasons.includes('Missing analysis diagnostics.'));
  rmSync(join(root, 'new.js'));
  symlinkSync('missing.js', join(root, 'dangling.js'));
  assert.equal(run().status, 1, 'a dangling untracked symlink must not disappear from the export');
  assert.deepEqual(auditSummary(root).changed_files, ['dangling.js']);
  unlinkSync(join(root, 'dangling.js'));
  rmSync(join(root, 'index.js'));
  assert.equal(run().status, 1);
  assert.deepEqual(auditSummary(root).changed_files, ['index.js']);
  git('add', '--update');
  assert.equal(run('--staged').status, 1, 'staged source deletion is still a nonempty index export');
  assert.deepEqual(auditSummary(root).changed_files, ['index.js']);
});

test('step completion requires its explicit starting revision', (t) => {
  const { run } = auditFixture(t);
  const result = run('--step');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Step completion requires --base/);
});

function aggregateFixture(t, environment = {}) {
  const { root, git } = auditFixture(t);
  const reporter = 'scripts/ci-test-result-reporter.mjs';
  writeFileSync(join(root, reporter), readFileSync(reporter));
  const manifestPath = join(root, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.scripts['test:factory'] = 'node --test scripts/factory-interface.check.mjs';
  manifest.scripts.build = 'node index.js';
  writeFileSync(
    join(root, 'scripts/flow-browser.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { flowBrowserSmokeCases } from './browser-scenario-policy.mjs';
const output = process.env.TIMEY_FLOW_BROWSER_OUTPUT;
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'results.json'), JSON.stringify({
  results: flowBrowserSmokeCases.map((name) => ({ name, passed: true })),
}));
`
  );
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(join(root, 'tsconfig.json'), '{"compilerOptions":{"skipLibCheck":true},"files":["index.ts"]}\n');
  writeFileSync(join(root, 'index.ts'), 'console.log("types");\n');
  writeFileSync(
    join(root, 'fixture.test.js'),
    'import { test, expect } from "vitest";\ntest("fixture", () => expect(1).toBe(1));\n'
  );
  const interfacePath = join(root, 'scripts/factory-interface.check.mjs');
  const interfaceCheck = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
test('interface dispatch sentinel', () => {
  assert.notEqual(process.cwd(), ${JSON.stringify(root)});
  assert.equal(process.env.GIT_INDEX_FILE, undefined);
  assert.equal(execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(), process.cwd());
});
`;
  writeFileSync(interfacePath, interfaceCheck);
  git('add', '.');
  git('commit', '-qm', 'aggregate fixture');
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(root, '.issues'), { recursive: true });
  const queuePath = join(root, '.issues/report.md');
  writeFileSync(queuePath, 'queue must remain unchanged\n');
  // Leave distinct staged and unstaged source so preservation covers both.
  writeFileSync(join(root, 'index.js'), 'console.log("staged");\n');
  git('add', 'index.js');
  writeFileSync(join(root, 'index.js'), 'console.log("working");\n');
  const run = (...args) => {
    const before = {
      head: git('rev-parse', 'HEAD'),
      index: git('diff', '--cached', '--binary'),
      source: git('diff', '--binary'),
      queue: readFileSync(queuePath, 'utf8'),
    };
    // Start a fresh public CLI invocation, rather than a nested node:test runner.
    const env = {
      ...process.env,
      GIT_INDEX_FILE: join(root, '.git/index'),
      TIMEY_FACTORY_LOCAL_RESULTS: join(root, '.issues/failures.json'),
      ...environment,
    };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [resolve('scripts/verify.mjs'), '--base', base, ...args], {
      cwd: root,
      encoding: 'utf8',
      env,
    });
    assert.equal(git('rev-parse', 'HEAD'), before.head);
    assert.equal(git('diff', '--cached', '--binary'), before.index);
    assert.equal(git('diff', '--binary'), before.source);
    assert.equal(readFileSync(queuePath, 'utf8'), before.queue);
    const evidence = join(root, '.issues/evidence');
    const summaryPath = readdirSync(evidence)
      .filter((name) => name.endsWith('-summary.json'))
      .sort()
      .at(-1);
    const summary = JSON.parse(readFileSync(join(evidence, summaryPath), 'utf8'));
    return { result, summary, factory: summary.checks.find((check) => check.name === 'factory') };
  };
  return { root, run, interfacePath, interfaceCheck, git, base };
}

function formatFixtureFile(root, path) {
  const result = spawnSync(resolve('node_modules/.bin/vp'), ['fmt', path], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}

test('Early CI checks clone the snapshot before preparing test results', (t) => {
  const { run } = aggregateFixture(t);
  const { result, summary } = run('--ci-suite', 'early');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(summary.ciSuite, 'early');
  assert.deepEqual(summary.changed_files, ['index.js']);
  assert.deepEqual(
    summary.checks.map(({ name, passed }) => [name, passed]),
    [
      ['format-changed', true],
      ['fallow', true],
      ['typecheck', true],
    ]
  );
});

test('formatting handles changed symbolic links while still checking changed target source', (t) => {
  const { root, run } = aggregateFixture(t, { NODE_OPTIONS: '--no-warnings --test-reporter=tap' });
  symlinkSync('index.js', join(root, 'helper-link'));
  const { result, summary } = run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(summary.changed_files.includes('helper-link'));
  const formatting = summary.checks.find((check) => check.name === 'format-changed');
  assert.equal(formatting.passed, true);
  assert.ok(formatting.command.includes('./index.js'));
  assert.equal(formatting.command.includes('./helper-link'), false);
});

test('aggregate verification dispatches the package factory suite in an isolated export', (t) => {
  const { root, run, interfacePath, interfaceCheck } = aggregateFixture(t);
  writeFileSync(interfacePath, interfaceCheck + 'throw Error("deliberate interface failure");\n');
  formatFixtureFile(root, 'scripts/factory-interface.check.mjs');
  const failed = run();
  assert.equal(failed.result.status, 1, failed.result.stdout + failed.result.stderr);
  assert.equal(failed.factory.passed, false, readFileSync(failed.factory.log, 'utf8'));
  assert.match(readFileSync(failed.factory.log, 'utf8'), /deliberate interface failure/);
  assert.deepEqual(
    failed.summary.checks.map((check) => check.name),
    ['format-changed', 'fallow', 'browser', 'factory', 'typecheck', 'tests', 'build']
  );
  writeFileSync(interfacePath, interfaceCheck);
  const passed = run();
  assert.equal(
    passed.result.status,
    0,
    passed.summary.checks.map((check) => readFileSync(check.log, 'utf8')).join('\n')
  );
  assert.equal(passed.summary.passed, true);
  assert.match(readFileSync(passed.factory.log, 'utf8'), /interface dispatch sentinel/);
});

test('Merge skips a covered Factory suite but runs uncovered checks and rejects a changed snapshot', (t) => {
  const environment = {};
  const { root, run, git, base, interfacePath } = aggregateFixture(t, environment);
  git('add', 'index.js');
  git('commit', '-qm', 'Candidate');
  const reference = join(root, '.issues/github.json');
  const job = { name: 'Factory tests', shards: [{ id: 41 }] };
  const receipt = JSON.stringify({
    head: git('rev-parse', 'HEAD'),
    tree: git('rev-parse', 'HEAD^{tree}'),
    target: base,
    run: 13,
    attempt: 1,
    suites: { factory: job },
  });
  writeFileSync(reference, receipt);
  environment.TIMEY_MERGE_GITHUB = JSON.stringify({ path: reference, sha256: digest(receipt) });
  const first = run();
  assert.equal(first.result.status, 0, first.result.stdout + first.result.stderr);
  assert.deepEqual(first.factory.reusedFrom.job, job);
  assert.doesNotMatch(readFileSync(first.factory.log, 'utf8'), /interface dispatch sentinel/);
  assert.ok(first.summary.checks.some((check) => check.name === 'tests' && check.passed && !check.reusedFrom));
  writeFileSync(interfacePath, "throw Error('uncovered change');\n");
  formatFixtureFile(root, 'scripts/factory-interface.check.mjs');
  const next = run();
  assert.equal(next.factory.passed, false);
  assert.match(readFileSync(next.factory.log, 'utf8'), /uncovered change/);
});

test('Verify stops before Fallow and tests on an unformatted change', (t) => {
  const { root, run } = aggregateFixture(t);
  writeFileSync(join(root, 'index.js'), 'console.log(   "unformatted"   );\n');
  const { result, summary } = run();
  assert.equal(result.status, 1);
  assert.deepEqual(
    summary.checks.map(({ name, passed }) => [name, passed]),
    [['format-changed', false]]
  );
});

test('Verify stops before test suites on an introduced Fallow failure', (t) => {
  const { root } = aggregateFixture(t);
  writeFileSync(join(root, 'new-dead.js'), 'export const orphan = 1;\n');
  const result = spawnSync(process.execPath, [resolve('scripts/verify.mjs'), '--base', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TIMEY_FALLOW_ENFORCE: '1', TIMEY_FALLOW_WARNINGS: 'error' },
  });
  const summary = auditSummary(root);
  assert.equal(result.status, 1);
  assert.deepEqual(
    summary.checks.map(({ name, passed }) => [name, passed]),
    [
      ['format-changed', true],
      ['fallow', false],
    ]
  );
});

test('Work formats issue files and checks Fallow without starting a test suite', (t) => {
  const { root } = aggregateFixture(t);
  const path = join(root, 'index.js');
  const source = 'console.log(  "work change"  );\n';
  writeFileSync(path, source);
  const result = spawnSync(
    process.execPath,
    [resolve('scripts/verify.mjs'), '--work-checks', '--write-format', '--base', 'HEAD'],
    { cwd: root, encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.notEqual(readFileSync(path, 'utf8'), source);
  assert.deepEqual(
    auditSummary(root).checks.map(({ name }) => name),
    ['format-changed', 'fallow']
  );
});

test(
  'overlapping Work verifiers share one affected run only for the same snapshot',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { root, git } = auditFixture(t, {
      'scripts/pr-repair-tests.mjs': `
      import { appendFileSync, existsSync } from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      appendFileSync(process.env.RECORD, 'run\\n');
      const deadline = Date.now() + 15000;
      while (!existsSync(process.env.RECORD + '.release') && Date.now() < deadline) await setTimeout(25);
      console.log('fixture affected result');
      process.exitCode = 1;
    `,
    });
    const base = git('rev-parse', 'HEAD');
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(join(root, '.github/pr-repair-tests.json'), '{}\n');
    const record = join(root, '.issues', 'calls');
    const evidence = join(root, '.issues/evidence');
    const start = () =>
      new Promise((resolveRun) => {
        const child = execFile(
          process.execPath,
          [resolve('scripts/verify.mjs'), '--work-checks', '--base', base],
          { cwd: root, env: { ...process.env, RECORD: record } },
          (error, stdout, stderr) => resolveRun({ status: error?.code, output: stdout + stderr })
        );
        child.stdout.on('data', (chunk) => {
          if (chunk.includes('Sharing this affected compatibility run')) writeFileSync(record + '.release', '');
        });
      });
    const first = start();
    const second = start();
    for (const result of await Promise.all([first, second])) {
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, /fixture affected result/);
    }
    const summaries = readdirSync(evidence).filter((path) => path.endsWith('-summary.json'));
    const checks = summaries.map((file) => JSON.parse(readFileSync(join(evidence, file))).checks.at(-1));
    assert.equal(checks.filter((check) => check.shared).length, 1, JSON.stringify(checks));
    assert.equal(new Set(checks.map((check) => check.log)).size, 2);
    for (const check of checks) assert.match(readFileSync(check.log, 'utf8'), /fixture affected result/);
    assert.equal(readFileSync(record, 'utf8'), 'run\n');
    await start();
    assert.equal(readFileSync(record, 'utf8'), 'run\nrun\n');
  }
);

test(
  'Work shares successful checks without sharing changed inputs or interrupted results',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { shareWorkCheck } = await import('./verify-work-sharing.mjs');
    const { randomUUID } = await import('node:crypto');
    mkdirSync('.issues', { recursive: true });
    const root = mkdtempSync(join(process.cwd(), '.issues', 'work-check-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const signal = new AbortController().signal;
    const base = randomUUID();
    const success = { status: 0, stdout: 'pass', stderr: '' };
    const start = (tree, run, joined) => shareWorkCheck(root, { base, tree, timeoutMs: 5000 }, signal, run, joined);
    for (const interrupted of [false, true]) {
      const ready = Promise.withResolvers();
      const joined = Promise.withResolvers();
      const owner = start(
        'a',
        async () => {
          ready.resolve();
          await joined.promise;
          return interrupted ? { status: null, error: 'cancelled' } : success;
        },
        joined.resolve
      );
      await ready.promise;
      const changed = await start('b', async () => ({ ...success, stdout: 'changed' }));
      assert.equal(changed.stdout, 'changed');
      const follower = start('a', async () => ({ ...success, stdout: 'independent' }));
      await Promise.race([joined.promise, follower]);
      joined.resolve();
      await owner;
      const result = await follower;
      assert.equal(result.stdout, interrupted ? 'independent' : 'pass');
      assert.equal(Boolean(result.shared), !interrupted);
    }
  }
);

test('a focused Work checkpoint retains formatting and Fallow without replaying other PR checks', (t) => {
  const { root, git } = auditFixture(t, {
    'scripts/pr-repair-tests.mjs': 'throw Error("Other PR repair checks started");\n',
  });
  const base = git('rev-parse', 'HEAD');
  mkdirSync(join(root, '.github'), { recursive: true });
  writeFileSync(join(root, '.github/pr-repair-tests.json'), '{}\n');
  const run = (...args) =>
    spawnSync(process.execPath, [resolve('scripts/verify.mjs'), '--work-checks', '--base', base, ...args], {
      cwd: root,
      encoding: 'utf8',
    });

  const work = run();
  assert.equal(work.status, 1, work.stdout + work.stderr);
  const compatibility = auditSummary(root).checks.find(({ name }) => name === 'affected-compatibility');
  assert.match(readFileSync(compatibility.log, 'utf8'), /Other PR repair checks started/);

  const checkpoint = run('--checkpoint-only');
  assert.equal(checkpoint.status, 0, checkpoint.stdout + checkpoint.stderr);
  assert.deepEqual(
    auditSummary(root).checks.map(({ name, passed }) => [name, passed]),
    [
      ['format-changed', true],
      ['fallow', true],
    ]
  );
});

test('Work reports the failed Merge scenario on the committed candidate', (t) => {
  const scenario = 'Merge reconciles and publishes the issue before requesting GitHub readiness';
  const { root, git } = auditFixture(t, {
    'scripts/flow-browser.mjs': `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const output = process.env.TIMEY_FLOW_BROWSER_OUTPUT;
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, 'results.json'), JSON.stringify({ results: [
        { name: 'Daily closure review', passed: true },
        { name: ${JSON.stringify(scenario)}, passed: false },
      ] }));
      process.exitCode = 1;
    `,
    'scripts/flow-executor.check.mjs': `
      import test from 'node:test';
      test('Merge retains repaired check results and earlier Work proof through the Artifact store', () => {});
      test('Unrelated test', () => { throw Error('This test must be skipped'); });
    `,
  });
  const base = git('rev-parse', 'HEAD');
  const run = (path) => {
    writeFileSync(join(root, path), 'console.log("candidate");\n');
    git('add', path);
    git('-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'candidate');
    return spawnSync(
      process.execPath,
      [resolve('scripts/verify.mjs'), '--work-checks', '--work-merge-checks', '--base', base],
      { cwd: root, encoding: 'utf8' }
    );
  };
  const unrelated = run('index.js');
  assert.equal(unrelated.status, 0, unrelated.stdout + unrelated.stderr);
  assert.deepEqual(
    auditSummary(root).checks.map(({ name }) => name),
    ['format-changed', 'fallow']
  );

  const merge = run('scripts/factory-ui/flow-merge.mjs');
  assert.equal(merge.status, 1, merge.stdout + merge.stderr);
  const { revision, checks } = auditSummary(root);
  assert.equal(revision, git('rev-parse', 'HEAD'));
  const browser = checks.find(({ name }) => name === 'work-merge-ordering');
  assert.deepEqual(browser.failedScenarios, [scenario]);
  assert.equal(browser.passed, false);
  assert.match(merge.stdout, new RegExp('FAIL ' + scenario));
  assert.ok(browser.artifacts.some(({ path }) => path.endsWith('/results.json')));
  assert.equal(checks.find(({ name }) => name === 'work-merge-artifact-replay').passed, true);
});

test('step and commit audits block only introduced findings in changed files', (t) => {
  const { root, git, run } = auditFixture(t, { 'unused.js': 'export const unused = 1;\n' });
  // Inherited dead code in an already-tracked file does not block under new-only.
  writeFileSync(join(root, 'unused.js'), 'export const unused = 2;\n');
  git('add', '.');
  for (const args of [['--step', '--base', 'HEAD'], ['--staged']]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  writeFileSync(join(root, 'new-dead.js'), 'export const orphan = 1;\n');
  git('add', 'new-dead.js');
  const introduced = run('--step', '--base', 'HEAD');
  assert.equal(introduced.status, 1, introduced.stdout + introduced.stderr);
  assert.match(introduced.stdout, /FAIL fallow/);
});

test('pre-commit hook blocks introduced dead code even when optional enforcement is disabled', (t) => {
  const { root, git } = auditFixture(t);
  git('config', 'core.hooksPath', resolve('.githooks'));
  writeFileSync(join(root, 'new-dead.js'), 'export const orphan = 1;\n');
  git('add', '.');
  const beforeHead = git('rev-parse', 'HEAD');
  const beforeEntries = git('ls-files', '--stage');
  const beforeDiff = git('diff', '--cached', '--binary');
  const commit = (message) =>
    spawnSync('git', ['commit', '-qm', message], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GIT_INDEX_FILE: join(root, '.git/index'), TIMEY_FALLOW_ENFORCE: '0' },
    });
  const failed = commit('hook probe');
  assert.notEqual(failed.status, 0, failed.stdout + failed.stderr);
  assert.match(failed.stdout + failed.stderr, /FAIL fallow/);
  assert.equal(git('rev-parse', 'HEAD'), beforeHead);
  assert.equal(git('ls-files', '--stage'), beforeEntries);
  assert.equal(git('diff', '--cached', '--binary'), beforeDiff);
  writeFileSync(join(root, 'index.js'), 'import { orphan } from "./new-dead.js";\nconsole.log(orphan);\n');
  execFileSync(join(root, 'node_modules/.bin/vp'), ['fmt', './index.js'], { cwd: root });
  git('add', '.');
  const passed = commit('hook probe fixed');
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.notEqual(git('rev-parse', 'HEAD'), beforeHead);
});

test('pre-push audits the outgoing commit even after a fast-forward and keeps JSON in evidence', (t) => {
  const { root, git } = auditFixture(t);
  const base = git('rev-parse', 'HEAD');
  git('switch', '-c', 'incoming');
  writeFileSync(join(root, 'new-dead.js'), 'export const orphan = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'Introduce a finding');
  const candidate = git('rev-parse', 'HEAD');
  git('switch', '-c', 'dev', base);
  git('merge', '--ff-only', 'incoming');
  git('rm', 'new-dead.js');
  const push = (tip) =>
    spawnSync(resolve('.githooks/pre-push'), ['origin'], {
      cwd: root,
      encoding: 'utf8',
      input: 'refs/heads/dev ' + tip + ' refs/heads/dev ' + base + '\n',
      env: { ...process.env, TIMEY_FALLOW_ENFORCE: '0' },
    });
  const result = push(candidate);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /FAIL fallow/);
  assert.doesNotMatch(result.stdout + result.stderr, /schema_version/);
  const report = auditSummary(root);
  assert.equal(report.snapshot_tree, git('rev-parse', candidate + '^{tree}'));
  assert.equal(report.base, base);
  assert.equal(JSON.parse(readFileSync(report.checks[0].log, 'utf8')).kind, 'audit');
  git('commit', '-qm', 'Remove finding');
  const clean = git('rev-parse', 'HEAD');
  git('switch', 'incoming');
  const passed = push(clean);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.doesNotMatch(passed.stdout + passed.stderr, /schema_version/);
  assert.equal(auditSummary(root).revision, clean);
});

test('the pre-merge-commit hook audits a clean automatic merge before Git commits it', (t) => {
  const { root, git } = auditFixture(t);
  const issueBranch = git('branch', '--show-current');
  git('switch', '-c', 'incoming');
  writeFileSync(join(root, 'new-dead.js'), 'export const orphan = 1;\n');
  git('add', 'new-dead.js');
  git('commit', '-qm', 'Introduce a finding');
  git('switch', issueBranch);
  writeFileSync(join(root, 'index.js'), 'console.log("issue work");\n');
  git('commit', '-qam', 'Preserve independent issue work');
  const before = git('rev-parse', 'HEAD');
  git('config', 'core.hooksPath', resolve('.githooks'));

  const result = spawnSync('git', ['merge', '--no-edit', 'incoming'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /FAIL fallow/);
  assert.equal(git('rev-parse', 'HEAD'), before);
  assert.equal(git('rev-parse', 'MERGE_HEAD'), git('rev-parse', 'incoming'));
  assert.equal(git('ls-files', '-u'), '');
});

test('a real zero-exit Fallow warning blocks the step checkpoint', (t) => {
  const { root, run } = auditFixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'fallow-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const entry = join(outside, 'issues.html');
  writeFileSync(entry, '<!doctype html><title>External command entry fixture</title>');
  const file = join(root, 'package.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.scripts.outside = 'open ' + JSON.stringify(entry);
  writeFileSync(file, JSON.stringify(manifest));
  const result = run('--step', '--base', 'HEAD');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const evidence = join(root, '.issues/evidence');
  const summary = readdirSync(evidence).find((name) => name.endsWith('-summary.json'));
  const check = JSON.parse(readFileSync(join(evidence, summary), 'utf8')).checks[0];
  assert.equal(check.exit, 0);
  assert.equal(check.passed, false);
  assert.ok(check.reasons.some((reason) => reason.includes('warning')));
  assert.equal(auditSummary(root).phases.find((phase) => phase.name === 'fallow').passed, false);
});

test('execution preflight checks actual localhost access and exact installed dependency locks', async (t) => {
  const { listenerPreflight, dependencyPreflight } = await import('./verify-preflight.mjs');
  const { root } = auditFixture(t);
  await listenerPreflight();
  assert.doesNotThrow(() => dependencyPreflight(root, root, []));
  assert.throws(() => dependencyPreflight(root, root, ['missing-workspace']), /workspace dependencies missing/);
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'changed lock');
  assert.throws(() => dependencyPreflight(root, root, []), /do not match/);
});

test('cancelling verification stops only its owned process group and retains failure', async (t) => {
  const { runVerificationProcess } = await import('./verify-process.mjs');
  const { root } = gitFixture(t, 'verify-cancel-');
  const signal = new AbortController();
  const task = runVerificationProcess(
    process.execPath,
    ['-e', 'setInterval(()=>{},1000)'],
    { signal: signal.signal },
    join(root, 'check.log')
  );
  signal.abort();
  const result = await task;
  assert.notEqual(result.status, 0);
  assert.match(result.error, /cancelled/);
  assert.ok(result.pid);
  assert.throws(() => process.kill(result.pid, 0), /ESRCH/);
  const cancelled = await runVerificationProcess(
    process.execPath,
    ['-e', 'throw Error("must not start")'],
    { signal: signal.signal },
    join(root, 'not-started.log')
  );
  assert.equal(cancelled.pid, undefined);
  assert.match(cancelled.error, /cancelled/);
});

test('listener refusal stops preflight with an actionable environment error', async () => {
  const { EventEmitter } = await import('node:events');
  const { hasVerificationPreflightError, listenerPreflight } = await import('./verify-preflight.mjs');
  const server = new EventEmitter();
  server.listen = () => queueMicrotask(() => server.emit('error', { code: 'EPERM' }));
  await assert.rejects(
    listenerPreflight(() => server),
    (error) => error.code === 'PREFLIGHT_LISTENER' && hasVerificationPreflightError(error.message)
  );
  assert.equal(hasVerificationPreflightError('Error: listen EACCES: permission denied 127.0.0.1:0'), true);
  assert.equal(hasVerificationPreflightError('Error: listen EPERM: operation not permitted 127.0.0.1:0'), true);
  assert.equal(
    hasVerificationPreflightError(
      'Execution preflight: installed dependencies do not match the snapshot lockfile. Run pnpm install --frozen-lockfile.'
    ),
    true
  );
});

test('browser interaction failures block aggregate verification while remaining checks still run', (t) => {
  const { root, run } = aggregateFixture(t);
  const path = 'scripts/flow-browser.mjs';
  writeFileSync(join(root, path), "throw Error('browser interaction regression');\n");
  formatFixtureFile(root, path);
  const { result, summary } = run();
  assert.equal(result.status, 1);
  assert.equal(summary.checks.find((check) => check.name === 'browser').passed, false);
  assert.equal(summary.checks.find((check) => check.name === 'factory').passed, true);
  assert.equal(summary.checks.find((check) => check.name === 'build').passed, true);
});

test('branch verification reports missing saved cases and oversized paths before the full suite', (t) => {
  const { root, run, interfacePath } = aggregateFixture(t, {
    TIMEY_FALLOW_ENFORCE: '1',
    TIMEY_FALLOW_WARNINGS: 'error',
  });
  for (const script of [
    'pr-repair-tests.mjs',
    'pr-repair-case-reporter.mjs',
    'retro-replay.mjs',
    'retro-git-trace.mjs',
    'flow-integration-tests.json',
  ]) {
    writeFileSync(join(root, 'scripts', script), readFileSync(join('scripts', script)));
    formatFixtureFile(root, join('scripts', script));
  }
  const directory = '.github/pr-repair-tests';
  mkdirSync(join(root, directory), { recursive: true });
  const record = {
    version: 2,
    name: 'Named compatibility cases',
    expectedTests: ['present', 'missing'],
    command: ['node', '--test', '--test-name-pattern=^(present|missing)$', 'scripts/factory-interface.check.mjs'],
    source: { runId: '1', jobId: '2', checkout: 'a'.repeat(40), tree: 'b'.repeat(40) },
  };
  writeFileSync(interfacePath, "import { test } from 'node:test';\ntest('present', () => {});\n");
  const named = directory + '/named.json';
  const oversized = directory + '/oversized.json';
  writeFileSync(join(root, named), JSON.stringify(record));
  writeFileSync(
    join(root, oversized),
    JSON.stringify({
      ...record,
      name: 'Oversized path',
      command: record.command.with(3, 'x'.repeat(501) + '.mjs'),
    })
  );
  for (const path of [record.command.at(-1), named, oversized]) formatFixtureFile(root, path);
  const { result, summary } = run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const check = summary.checks.find(({ name }) => name === 'affected-compatibility');
  assert.ok(check, result.stdout + result.stderr);
  const output = readFileSync(check.log, 'utf8');
  assert.match(output, /Oversized path.*at most 500 characters/);
  assert.match(output, /Expected Node cases did not pass: missing/);
  assert.equal(
    summary.checks.some(({ name }) => name === 'factory'),
    false
  );
});

test('stack verification runs every browser shard with separate retained evidence', (t) => {
  const { root, run } = aggregateFixture(t);
  writeFileSync(
    join(root, 'scripts/flow-browser.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const part = process.argv[2];
const output = process.env.TIMEY_FLOW_BROWSER_OUTPUT;
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'results.json'), JSON.stringify({ part }));
if (part === '--ci-part=1b-issues') process.exitCode = 1;
`
  );
  formatFixtureFile(root, 'scripts/flow-browser.mjs');
  const { result, summary, factory } = run('--stack-browser-parts');
  assert.equal(result.status, 1);
  assert.equal(factory.passed, true);
  const browsers = summary.checks.filter(({ name }) => name.startsWith('flow-browser-'));
  assert.equal(browsers.length, 6);
  const parts = browsers.map(({ passed, artifacts }) => [
    JSON.parse(readFileSync(artifacts[0].path, 'utf8')).part,
    passed,
  ]);
  assert.deepEqual(Object.fromEntries(parts), {
    '--ci-part=1a-workspace': true,
    '--ci-part=1a-inbox': true,
    '--ci-part=1b-project': true,
    '--ci-part=1b-issues': false,
    '--ci-part=2a': true,
    '--ci-part=2b': true,
  });
});

test('stack verification saves its first failure and keeps the original source and dependencies for later checks', async (t) => {
  const { root, git } = auditFixture(t);
  const dependencies = join(root, 'node_modules');
  unlinkSync(dependencies);
  for (const dir of ['.pnpm', '.bin']) mkdirSync(join(dependencies, dir), { recursive: true });
  const lock = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')
    .split(/(?:^|\n)---\s*\n/)
    .filter(Boolean)
    .at(-1);
  writeFileSync(join(dependencies, '.pnpm/lock.yaml'), lock);
  for (const name of ['vp', 'tsc'])
    writeFileSync(join(dependencies, '.bin', name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const manifestPath = join(root, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  Object.assign(manifest.scripts, { 'test:factory': 'node factory-fixture.mjs', build: 'node index.js' });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const release = join(root, '.issues/release');
  const installed = join(dependencies, 'version.txt');
  writeFileSync(installed, 'original');
  writeFileSync(
    join(root, 'factory-fixture.mjs'),
    `import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const deadline = Date.now() + 15000;
while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) await delay(25);
assert.ok(existsSync(${JSON.stringify(release)}), 'Repair did not start while this check waited.');
assert.match(readFileSync('index.js', 'utf8'), /baseline/);
assert.equal(readFileSync('node_modules/version.txt', 'utf8'), 'original');
`
  );
  writeFileSync(
    join(root, 'scripts/flow-browser.mjs'),
    `import assert from 'node:assert/strict';
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(flowBrowserSmokeArgs.slice(1))});
const view = { instructions: 'If a local-server check fails with listen EPERM or listen EACCES, request native execution permission.', code: 'PREFLIGHT_LISTENER' };
assert.fail('Work did not finish and pause the route.\\n' + JSON.stringify(view));
`
  );
  git('add', '.');
  git('commit', '-qm', 'stack fixture');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const notice = Promise.withResolvers();
  const controller = new AbortController();
  const execution = runStackVerification(
    { signal: controller.signal, onProgress() {} },
    { checkout: realpathSync(root), base: head },
    join(root, '.issues/run'),
    (command) => executeCommand({ ...command, environment: { ...command.environment, TIMEY_FALLOW_ENFORCE: '0' } }),
    undefined,
    undefined,
    notice.resolve
  );
  const stopped = execution.catch((error) => error);
  try {
    const failure = await Promise.race([notice.promise, stopped]);
    assert.match(failure.message, /A local check failed while the full suite was running/);
    const first = JSON.parse(readFileSync(failure.verificationFailure.summaries[0], 'utf8'));
    assert.deepEqual([first.revision, first.snapshot_tree, first.base], [head, tree, head]);
    assert.deepEqual(
      first.checks.map(({ name }) => name),
      ['browser']
    );
    assert.match(readFileSync(first.checks[0].log, 'utf8'), /Work did not finish and pause the route/);
    writeFileSync(join(root, 'index.js'), 'console.log("repaired");\n');
    git('add', 'index.js');
    git('commit', '-qm', 'repair');
    writeFileSync(installed, 'replaced');
    writeFileSync(release, '');

    await assert.rejects(execution, (error) => {
      const report = JSON.parse(readFileSync(error.verificationFailure.summaries[0], 'utf8'));
      assert.deepEqual([report.revision, report.snapshot_tree, report.base], [head, tree, head]);
      const factory = report.checks.find(({ name }) => name === 'factory');
      assert.equal(factory.passed, true, readFileSync(factory.log, 'utf8'));
      assert.equal(report.checks.find(({ name }) => name === 'build').passed, true);
      assert.equal(report.passed, false);
      return true;
    });
  } finally {
    controller.abort();
    await stopped;
  }
});

test('failed checks print assertion details for every failed test in the CI console', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'verify-failure-output-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'failures.test.mjs');
  writeFileSync(
    path,
    `import { test } from 'node:test'; import assert from 'node:assert/strict';
    for (let i = 0; i < 16; i++) test('failure ' + i, () => assert.equal('actual-' + i, 'expected-' + i));`
  );
  const env = { ...process.env, FORCE_COLOR: '0' };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const failed = spawnSync(process.execPath, ['--test', '--test-reporter=spec', path], {
    encoding: 'utf8',
    env,
  });
  assert.equal(failed.status, 1);
  const verifier = readFileSync('scripts/verify.mjs', 'utf8');
  const source = verifier.slice(
    verifier.indexOf('function browserEvidence('),
    verifier.indexOf('function coverageEnvironment(')
  );
  const lines = [];
  const record = new Function(
    'join',
    'reportDir',
    'stamp',
    'writeReport',
    'checkAssessment',
    'isBrowserCheck',
    'report',
    'console',
    'let failure = false; const snapshot = null;\n' + source + '\nreturn recordCheck;'
  )(
    join,
    '/tmp/evidence',
    'fixture',
    () => {},
    () => ({ passed: false }),
    () => false,
    { checks: [] },
    {
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
    }
  );
  record('factory', ['node', '--test'], { stdout: failed.stdout, stderr: failed.stderr, status: 1 }, {});
  const printed = lines.join('\n');
  assert.match(printed, /actual-0/);
  assert.match(printed, /expected-15/);
  assert.match(printed, /AssertionError/);
  assert.match(printed, /at /);
  assert.doesNotMatch(printed, /more failure lines/);
  lines.length = 0;
  record(
    'factory',
    ['node', '--test'],
    { stdout: failed.stdout + '\n✖ failing tests:\nsecond command failed', status: 1 },
    {}
  );
  assert.match(lines.join('\n'), /expected-0/);
  assert.match(lines.join('\n'), /second command failed/);
  lines.length = 0;
  record('build', ['build'], { stderr: 'Error: Cannot resolve dependency\n  at build.mjs:12:4', status: 1 }, {});
  assert.match(lines.join('\n'), /Cannot resolve dependency\n  at build.mjs:12:4/);
});

test('verification forwards stdout and stderr before the child finishes and retains its log', async (t) => {
  const { spawn } = await import('node:child_process');
  const { root } = gitFixture(t, 'verify-live-output-');
  const release = join(root, 'release');
  const log = join(root, 'command.log');
  const runner = join(root, 'runner.mjs');
  const modulePath = new URL('./verify-process.mjs', import.meta.url).href;
  writeFileSync(
    runner,
    `
    import { runVerificationProcess } from ${JSON.stringify(modulePath)};
    const result = await runVerificationProcess(process.execPath, ['-e', ${JSON.stringify(`
      const fs = require('node:fs');
      process.stdout.write('live stdout marker\\n');
      process.stderr.write('live stderr marker\\n');
      const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); } }, 10);
    `)}], { cwd: ${JSON.stringify(root)}, streamOutput: true }, ${JSON.stringify(log)});
    process.exitCode = result.status ?? 1;
  `
  );
  const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise((resolve) => child.once('close', resolve));
  const output = { stdout: '', stderr: '' };
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('No live output arrived before child completion')), 3000);
      for (const channel of ['stdout', 'stderr'])
        child[channel].on('data', (chunk) => {
          output[channel] += chunk;
          if (output.stdout.includes('live stdout marker') && output.stderr.includes('live stderr marker')) resolve();
        });
      child.once('error', reject);
    });
    assert.equal(child.exitCode, null, 'output must be visible while the command is still running');
    assert.match(readFileSync(log, 'utf8'), /live stdout marker/);
    assert.match(readFileSync(log, 'utf8'), /live stderr marker/);
  } finally {
    clearTimeout(timer);
    writeFileSync(release, 'finish');
    await closed;
  }
  assert.equal(child.exitCode, 0);
});
