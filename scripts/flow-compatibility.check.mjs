import { affectedCIRecords } from './factory-ui/flow-ci-preflight.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { compatibilityChecks, runMergeCompatibility } from './factory-ui/flow-compatibility.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { gitFixture } from './git-fixture.mjs';
import { ciResultEnvironment } from './verify-test-results.mjs';

const directory = '.github/pr-repair-tests';
const manifest = directory + '/factory-deploy-startup.json';
const cases = ['deployment replaces the listener', 'deployment records recovery'];
const record = {
  ...JSON.parse(readFileSync(new URL('../' + manifest, import.meta.url), 'utf8')),
  name: 'Grouped fixture display name',
  expectedTests: cases,
  command: ['node', '--test', '--test-name-pattern=^(?:' + cases.join('|') + ')$', 'scripts/factory-deploy.check.mjs'],
};
const tapCommand = [
  ...record.command.slice(0, 2),
  '--test-reporter=tap',
  '--test-reporter-destination=stdout',
  ...record.command.slice(2),
];

function commit(fixture, path, contents) {
  const destination = join(fixture.root, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, contents);
  fixture.git('add', path);
  fixture.git('commit', '-qm', 'Change ' + path);
  return fixture.git('rev-parse', 'HEAD');
}

function preflight(fixture, originalHead, target, execute) {
  const head = fixture.git('rev-parse', 'HEAD');
  return runMergeCompatibility(
    { signal: new AbortController().signal, onProgress() {} },
    { checkout: fixture.root },
    join(fixture.root, 'proof'),
    originalHead,
    { head, target },
    execute
  );
}

test('repair manifests and dependencies select checks from both sides of a combined candidate', async (t) => {
  for (const side of ['issue', 'target']) {
    for (const change of ['add manifest', 'edit manifest', 'dependency', 'unrelated']) {
      await t.test(side + ' changes ' + change, async (subtest) => {
        const fixture = gitFixture(subtest, 'timey-merge-repair-');
        let base = commit(fixture, 'README.md', 'base\n');
        if (change !== 'add manifest') base = commit(fixture, manifest, JSON.stringify(record));
        fixture.git('switch', '-qc', side);
        const updatedRecord = { ...record, name: 'Changed grouped fixture display name' };
        const path = {
          'add manifest': manifest,
          'edit manifest': manifest,
          dependency: 'scripts/factory-deploy.check.mjs',
          unrelated: 'README.md',
        }[change];
        const editsManifest = path === manifest;
        const changed = commit(fixture, path, editsManifest ? JSON.stringify(updatedRecord) : 'modified\n');
        const otherSide = side === 'issue' ? 'target' : 'issue';
        fixture.git('switch', '-C', otherSide, base);
        const other = commit(fixture, 'independent.txt', 'Independent change\n');
        fixture.git('merge', '--no-edit', changed);
        const originalHead = side === 'issue' ? changed : other;
        const target = side === 'target' ? changed : other;
        const head = fixture.git('rev-parse', 'HEAD');
        const selected = compatibilityChecks(fixture.root, originalHead, { head, target });
        assert.deepEqual(
          selected.map(({ command }) => command),
          change === 'unrelated' ? [] : [record.command]
        );
        const actual = [];
        const evidence = await preflight(fixture, originalHead, target, ({ command, args, log }) => {
          actual.push([command, ...args]);
          writeFileSync(log, cases.map((name, index) => 'ok ' + (index + 1) + ' - ' + name).join('\n'));
          return Promise.resolve();
        });
        assert.deepEqual(actual, change === 'unrelated' ? [] : [tapCommand]);
        if (change === 'unrelated') return assert.deepEqual(evidence, []);
        const report = JSON.parse(readFileSync(evidence.at(-1).path, 'utf8'));
        assert.equal(report.candidate.head, fixture.git('rev-parse', 'HEAD'));
        assert.equal(report.target, target);
        assert.ok(Number.isInteger(report.checks[0].runtimeMs));
        assert.deepEqual(
          report.checks.map(({ name, passed }) => [name, passed]),
          [[editsManifest ? updatedRecord.name : record.name, true]]
        );
      });
    }
  }
});

test('grouped repair verifies the individual Node cases reported by the saved command', async (t) => {
  const fixtureOptions = '--no-warnings --title="Merge fixture"';
  const cases = ['deployment #454 replaces the listener', String.raw`deployment records \# recovery`];
  const namedRecord = {
    ...record,
    expectedTests: cases,
    command: record.command.map((arg) =>
      arg.startsWith('--test-name-pattern=')
        ? String.raw`--test-name-pattern=^(?:deployment #454 replaces the listener|deployment records \\# recovery)$`
        : arg
    ),
  };
  for (const outcome of ['passes', 'passes with CI reporters', 'missing', 'fails', 'skipped', 'todo']) {
    await t.test(outcome, async (subtest) => {
      const fixture = gitFixture(subtest, 'timey-merge-node-');
      const originalOptions = process.env.NODE_OPTIONS;
      const ciOptions = ciResultEnvironment(
        'factory',
        'factory',
        { NODE_OPTIONS: fixtureOptions },
        process.cwd(),
        join(fixture.root, 'ci results')
      );
      process.env.NODE_OPTIONS =
        outcome === 'passes with CI reporters' ? ciOptions.NODE_OPTIONS : fixtureOptions + ' --test-reporter=tap';
      subtest.after(() => {
        if (originalOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = originalOptions;
      });
      const base = commit(fixture, 'README.md', 'base\n');
      commit(fixture, manifest, JSON.stringify(namedRecord));
      const passes = outcome.startsWith('passes');
      const body =
        {
          fails: '() => { throw Error("expected failure"); }',
          skipped: '{ skip: true }, () => {}',
          todo: '{ todo: true }, () => {}',
        }[outcome] ?? (passes ? '() => {}' : '');
      const source =
        'import assert from "node:assert/strict";\n' +
        'import { test } from "node:test";\n' +
        'test(' +
        JSON.stringify(cases[0]) +
        ', () => assert.equal(process.env.NODE_OPTIONS, ' +
        JSON.stringify(fixtureOptions) +
        '));\n' +
        (body ? 'test(' + JSON.stringify(cases[1]) + ', ' + body + ');\n' : '');
      const head = commit(fixture, record.command.at(-1), source);
      const actual = preflight(fixture, head, base, executeCommand);
      if (passes) {
        const evidence = await actual;
        const report = JSON.parse(readFileSync(evidence.at(-1).path, 'utf8'));
        assert.equal(report.checks[0].passed, true);
        assert.doesNotMatch(readFileSync(report.checks[0].log, 'utf8'), /Grouped fixture display name/);
      } else {
        await assert.rejects(actual, /Failed compatibility check Grouped fixture display name/);
      }
    });
  }
});

test('preflight selects the snapshot, retained shard cases and grouped Node checks', (t) => {
  const fixture = gitFixture(t, 'timey-ci-preflight-');
  const base = commit(fixture, 'README.md', 'base\n');
  commit(
    fixture,
    'scripts/browser-scenario-policy.mjs',
    readFileSync(new URL('./browser-scenario-policy.mjs', import.meta.url))
  );
  commit(fixture, 'scripts/flow-browser.mjs', '');
  commit(fixture, 'scripts/flow-executor.check.mjs', '');
  const head = commit(fixture, 'scripts/verify.check.mjs', 'changed verifier tests\n');
  const checks = compatibilityChecks(fixture.root, head, {
    head,
    target: base,
    jobs: [{ name: 'Flow browser (1b/2)' }],
  });
  assert.deepEqual(checks[0].command, ['node', 'scripts/verify.mjs', '--ci-suite', 'early', '--base', base]);
  assert.ok(
    checks.some(({ expectedCases }) =>
      expectedCases?.includes('Merge retains the original merge error when outcome inspection also fails')
    )
  );
  assert.deepEqual(
    checks.filter(({ command }) => command.includes('--ci-part=1b')).map(({ command }) => command.slice(3)),
    [
      ['--interface-state', '--sidebar-labels'],
      ['--workspace-open', '--project-settings-initialize', '--action-list-toggle'],
      ['--project-discuss', '--project-discuss-disposition', '--inbox-discuss'],
    ]
  );
});

test('the latest CI job selects an unchanged retained repair case', (t) => {
  const fixture = gitFixture(t, 'timey-latest-ci-repair-');
  const source = { ...record.source, runId: '12', jobId: '34' };
  const base = commit(fixture, directory + '/retained-case.json', JSON.stringify({ ...record, source }));
  const head = commit(fixture, 'README.md', 'unrelated\n');
  const selected = (jobId) =>
    compatibilityChecks(fixture.root, head, {
      head,
      target: base,
      jobs: [{ runId: '12', jobId }],
    }).map(({ command }) => command);
  assert.deepEqual(selected('34'), [record.command]);
  assert.deepEqual(selected('56'), []);
});

test('preflight selects the Pause and Restart outage check for Boss startup, Run admission, and Flow server controls', (t) => {
  const fixture = gitFixture(t, 'timey-controls-preflight-');
  const path = directory + '/flow-controls-store-outage.json';
  const outage = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const { command, expectedTests } = JSON.parse(outage);
  let target = commit(fixture, path, outage);
  for (const changed of [
    'scripts/factory-ui/boss-runtime.mjs',
    'scripts/factory-ui/flow-run-capacity.mjs',
    'scripts/factory-ui/http.mjs',
    'scripts/factory-ui/server-control.mjs',
    'README.md',
  ]) {
    const head = commit(fixture, changed, 'changed\n');
    const checks = compatibilityChecks(fixture.root, head, { head, target }).filter(
      (check) => check.command[2] === command[2]
    );
    assert.deepEqual(
      checks.map((check) => [check.command, check.expectedCases]),
      changed === 'README.md' ? [] : [[command, expectedTests]],
      changed
    );
    target = head;
  }
});

test('a successful Early checks snapshot needs no named Node test in its output', async (t) => {
  const fixture = gitFixture(t, 'timey-ci-snapshot-');
  const target = commit(fixture, 'README.md', 'base\n');
  const head = commit(fixture, '.github/workflows/test.yml', 'changed workflow\n');
  const evidence = await preflight(fixture, head, target, async ({ args, log }) => {
    assert.deepEqual(args, ['scripts/verify.mjs', '--ci-suite', 'early', '--base', target]);
    writeFileSync(log, 'PASS typecheck\n');
  });
  const report = JSON.parse(readFileSync(evidence.at(-1).path));
  assert.equal(report.checks[0].passed, true);
});

test('a later batch contribution replays the retained browser attribution cases on the combined tree', async (t) => {
  const fixture = gitFixture(t, 'timey-attribution-preflight-');
  const path = directory + '/ordered-work-replay-target-conflict.json';
  const original = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const { command, expectedTests } = JSON.parse(original);
  const registry = 'scripts/browser-scenario-policy.mjs';
  commit(fixture, registry, readFileSync(new URL('../' + registry, import.meta.url), 'utf8'));
  let base = commit(fixture, path, original);
  for (const changed of [
    'scripts/flow-browser.mjs',
    'scripts/flow-browser-attribution.check.mjs',
    'scripts/browser-response-origin.mjs',
    'scripts/flow-browser-project-discuss.mjs',
    'README.md',
  ]) {
    const head = commit(fixture, changed, 'Later contribution\n');
    const checks = compatibilityChecks(fixture.root, head, { head, target: base });
    const attribution = checks.filter((check) => check.command.includes('scripts/flow-browser-attribution.check.mjs'));
    assert.deepEqual(
      attribution.map((check) => [check.command, check.expectedCases]),
      changed === 'README.md' ? [] : [[command, expectedTests]]
    );
    base = head;
  }
});

test('Merge replays a recorded formatting and Fallow checkpoint', async (t) => {
  const fixture = gitFixture(t, 'timey-audit-replay-');
  const target = commit(fixture, 'README.md', 'base\n');
  const legacy = ['node', 'scripts/verify.mjs', '--work-checks', '--base', target];
  const command = [...legacy, '--checkpoint-only'];
  const checkpoint = { ...record, name: 'Work checkpoint', expectedTests: undefined };
  commit(fixture, directory + '/legacy-checkpoint.json', JSON.stringify({ ...checkpoint, command: legacy }));
  const head = commit(fixture, directory + '/work-checkpoint.json', JSON.stringify({ ...checkpoint, command }));
  const invocations = [legacy, command].values();
  const evidence = await preflight(fixture, head, target, async ({ command: tool, args, log }) => {
    assert.deepEqual([tool, ...args], invocations.next().value);
    writeFileSync(log, 'PASS format-changed\nPASS fallow\n');
  });
  const report = JSON.parse(readFileSync(evidence.at(-1).path));
  assert.deepEqual(
    report.checks.map(({ command, passed }) => ({ command, passed })),
    [
      { command: legacy, passed: true },
      { command, passed: true },
    ]
  );
});

const adminCommands = {
  'admin-typecheck': ['pnpm', 'run', 'typecheck'],
  'admin-visibility': ['pnpm', 'exec', 'vp', 'test', 'run', 'src/components/AdminVisibility.test.tsx'],
};

function checkRepair(t, path, repair, supported) {
  const fixture = gitFixture(t, 'timey-repair-command-');
  const registry = 'scripts/browser-scenario-policy.mjs';
  let target = commit(fixture, registry, readFileSync(new URL('../' + registry, import.meta.url)));
  if (repair.expectedTests) {
    const title = JSON.stringify(repair.expectedTests[0]);
    target = commit(
      fixture,
      'scripts/admin-repair.check.mjs',
      `import { test } from 'node:test'; test(${title}, () => {});`
    );
  }
  const head = commit(fixture, path, JSON.stringify(repair));
  const runner = fileURLToPath(new URL('./pr-repair-tests.mjs', import.meta.url));
  const work = spawnSync(process.execPath, [runner, '--affected', '--base', target], {
    cwd: fixture.root,
    encoding: 'utf8',
  });
  const merge = () => compatibilityChecks(fixture.root, head, { head, target });
  t.diagnostic(`${repair.command.join(' ')} Work exit ${work.status} ${work.stderr.trim()}`);
  if (supported) {
    assert.equal(work.status, 0, work.stderr);
    if (repair.expectedTests) assert.match(work.stdout, /PASS PR repair/);
    assert.deepEqual(
      merge().map((check) => check.command),
      [repair.command]
    );
    return;
  }
  const guidance = /node --test .*--test-name-pattern=.*expectedTests/;
  assert.equal(work.status, 1, work.stdout);
  assert.match(work.stderr, guidance);
  assert.throws(merge, guidance);
}

for (const [name, command] of Object.entries(adminCommands)) {
  const path = directory + '/' + name + '.json';
  const replacement = JSON.parse(readFileSync(new URL('../' + path, import.meta.url)));
  test('Work and Merge reject the original ' + name + ' repair from 63d9f1ce', (t) => {
    checkRepair(t, path, { ...replacement, command, expectedTests: undefined }, false);
  });
  test('Work and Merge accept the named ' + name + ' repair from 3b3298bf', (t) => {
    checkRepair(t, path, replacement, true);
  });
}

test('Work and Merge accept Flow browser repairs and Work checkpoints', (t) => {
  const checkpoint = ['node', 'scripts/verify.mjs', '--work-checks', '--base', 'a'.repeat(40)];
  for (const command of [
    ['node', 'scripts/flow-browser.mjs', '--project-discuss'],
    checkpoint,
    [...checkpoint, '--checkpoint-only'],
  ]) {
    checkRepair(t, directory + '/supported.json', { ...record, command, expectedTests: undefined }, true);
  }
});

test('shared playback collects related failures before broad checks and binds retries to current inputs', async (t) => {
  const fixture = gitFixture(t, 'shared-playback-');
  const plans = [
    'flow-controls-store-outage',
    'shared-playback-night-delivery',
    'shared-playback-night-retry',
    'shared-playback-recovery',
    'boss-dependent-start-restart',
    'factory-deploy-startup',
  ];
  const commands = new Map();
  for (const name of plans) {
    const path = directory + '/' + name + '.json';
    const bytes = readFileSync(new URL('../' + path, import.meta.url));
    const plan = JSON.parse(bytes);
    commands.set(plan.command[2], plan.expectedTests);
    commit(fixture, path, bytes);
  }
  const jobs = ['11', '12'].map((jobId) => ({ runId: '1', jobId }));
  for (const source of jobs) {
    const name = 'Shard ' + source.jobId;
    const pattern = '--test-name-pattern=^' + name + '$';
    commands.set(pattern, [name]);
    commit(
      fixture,
      directory + '/job-' + source.jobId + '.json',
      JSON.stringify({
        ...record,
        name,
        source,
        expectedTests: [name],
        command: ['node', '--test', pattern, 'scripts/shard.check.mjs'],
      })
    );
  }
  const target = fixture.git('rev-parse', 'HEAD');
  const original = commit(fixture, 'scripts/factory-ui/delivery-playback.mjs', 'changed');
  let round = 0;
  async function run(head, base, failedJobs, missing) {
    const folder = join(fixture.root, 'reports', String(++round));
    const calls = [];
    const check = runMergeCompatibility(
      { signal: new AbortController().signal, onProgress() {} },
      { checkout: fixture.root },
      folder,
      original,
      { head, target: base, shared: true, jobs: failedJobs },
      async ({ args, log }) => {
        const pattern = args.find((arg) => arg.startsWith('--test-name-pattern='));
        calls.push(pattern ?? args);
        const names = commands.get(pattern) ?? [];
        writeFileSync(
          log,
          names
            .filter((name) => !missing.includes(name))
            .map((name, i) => 'ok ' + (i + 1) + ' - ' + name)
            .join('\n')
        );
      }
    );
    if (missing.length) await assert.rejects(check, /Failed compatibility check/);
    else await check;
    const report = JSON.parse(readFileSync(join(folder, 'preflight.json')));
    assert.deepEqual(report.candidate, { head, tree: fixture.git('rev-parse', head + '^{tree}') });
    assert.equal(report.target, base);
    assert.deepEqual(
      report.checks
        .filter((c) => !c.passed)
        .flatMap((c) => c.expectedCases.filter((name) => missing.includes(name)))
        .sort(),
      missing.toSorted()
    );
    for (const c of report.checks.filter((c) => c.repairPlan)) {
      assert.equal(c.repairPlan.revision, head);
      assert.deepEqual(readFileSync(c.repairPlan.path), readFileSync(join(fixture.root, c.repairPlan.manifest)));
    }
    return calls;
  }
  const patterns = [...commands.keys()];
  const missing = [...commands.values()].map((names) => names[0]);
  const first = await run(original, target, [], missing.slice(0, 6));
  assert.deepEqual(first.toSorted(), patterns.slice(0, 6).sort());
  const fixed = commit(fixture, 'scripts/factory-ui/delivery-playback.mjs', 'fixed');
  const passed = await run(fixed, target, jobs.slice(0, 1), []);
  assert.deepEqual(passed.toSorted(), patterns.slice(0, 7).sort());
  const retry = await run(fixed, target, jobs, ['Shard 12']);
  assert.deepEqual(retry.toSorted(), patterns.toSorted());
  for (const path of ['pnpm-lock.yaml', 'scripts/verify-ci-suites.mjs']) {
    const head = commit(fixture, path, 'changed');
    const calls = await run(head, target, jobs, []);
    assert.deepEqual(calls[0], ['scripts/verify.mjs', '--ci-suite', 'early', '--base', target]);
    for (const pattern of patterns) assert.ok(calls.includes(pattern));
  }
  fixture.git('switch', '-qc', 'next', target);
  const moved = commit(fixture, 'target.txt', 'new target');
  fixture.git('merge', '--no-edit', fixed);
  const calls = await run(fixture.git('rev-parse', 'HEAD'), moved, jobs, []);
  assert.deepEqual(calls.toSorted(), patterns.toSorted());
});

test('pending compatibility can fill a spare slot beside a named group', async () => {
  const { verificationPlan } = await import('./factory-ui/verification-plan.mjs');
  const jobs = [
    { command: ['node', '--test', 'slow'], expectedCases: ['slow'] },
    { command: ['node', '--test', 'other'] },
  ];
  const started = [];
  const result = verificationPlan({}, null, 3).run(jobs, undefined, async (_, i) => started.push(i), undefined, {
    width: 2,
  });
  assert.deepEqual(started, [0, 1]);
  await result;
});

test('a freed focused worker starts queued checks while the other worker is busy', async () => {
  const { prepareIndependentChecks, verificationPlan } = await import('./factory-ui/verification-plan.mjs');
  const focus = Promise.withResolvers(),
    slow = Promise.withResolvers();
  const jobs = ['a', 'b'].map((name) => ({ command: ['node', '--test', name] }));
  const calls = [];
  const result = prepareIndependentChecks(
    new AbortController().signal,
    () => focus.promise,
    (signal, pool) =>
      verificationPlan({}, null, 2).run(
        jobs,
        signal,
        async (_, i) => {
          calls.push(i);
          if (!i) await slow.promise;
        },
        undefined,
        pool
      ),
    2
  );
  assert.deepEqual(calls, [0]);
  focus.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [0, 1]);
  slow.resolve();
  await result;
});

test('verification plan bounds independent checks, drains failures and preserves order', async () => {
  const { verificationPlan } = await import('./factory-ui/verification-plan.mjs');
  const plan = verificationPlan({}, null, 2);
  const jobs = ['one', 'two', 'three'].map((name) => ({ command: ['node', '--test', name] }));
  const latch = Promise.withResolvers();
  const started = [];
  const run = async ({ command }) => {
    const name = command.at(-1);
    started.push(name);
    if (name === 'one') await latch.promise;
    return name;
  };
  const result = plan.run(jobs, undefined, run, (name) => name === 'two');
  assert.deepEqual(started, ['one', 'two']);
  await new Promise((resolve) => setImmediate(resolve));
  latch.resolve();
  assert.deepEqual(await result, ['one', 'two']);
  assert.deepEqual(started, ['one', 'two']);
  const controller = new AbortController();
  await assert.rejects(
    plan.run(jobs, controller.signal, async () => {
      controller.abort();
    }),
    /aborted/
  );
});

test('verification plan shares browser evidence only for covered scenarios with intact matching inputs', async (t) => {
  const { verificationPlan } = await import('./factory-ui/verification-plan.mjs');
  const { digest } = await import('./factory-ui/common.mjs');
  const { root } = gitFixture(t, 'browser-plan-');
  const path = join(root, 'result');
  const file = { path, sha256: digest('receipt') };
  const candidate = { head: 'a', tree: 'b', target: 'c' };
  const policy = {
    isSelector: (flag) => ['--one', '--two'].includes(flag),
    isCiPart: () => false,
    scenarioName: (flag) => flag.slice(2),
  };
  const plan = verificationPlan(candidate, policy);
  const command = ['node', 'scripts/flow-browser.mjs', '--one'];
  let calls = 0;
  const run = async () => {
    calls++;
    writeFileSync(path, 'receipt');
    return {
      candidate,
      command,
      exit: 0,
      results: file,
      log: file,
      files: [],
      scenarios: [
        { name: 'one', passed: true },
        { name: 'two', passed: true },
      ],
    };
  };
  const grouped = { command: [...command, '--two'], timeoutMs: 240000 };
  const reversed = async () => {
    const check = await run();
    check.scenarios.reverse();
    return check;
  };
  const shared = await Promise.all([plan.browser(grouped, reversed), plan.browser(grouped, reversed)]);
  assert.equal(calls, 1);
  assert.deepEqual(shared[1].reusedFrom, file);
  assert.deepEqual((await plan.browser(grouped, reversed)).reusedFrom, file);
  const slow = { ...grouped, timeoutMs: 300000 };
  let failures = 0;
  const fail = async () => {
    failures++;
    return { exit: 1 };
  };
  const failed = await Promise.all([plan.browser(slow, fail), plan.browser(slow, fail)]);
  assert.equal(failures, 1);
  assert.deepEqual(
    failed.map((check) => check.exit),
    [1, 1]
  );
  const standalone = { command: [...command.slice(0, 2), '--two'] };
  assert.deepEqual(
    plan.groupsFirst([standalone, grouped, { ...grouped, timeoutMs: undefined }]).map((r) => r.command.length),
    [4, 4, 3]
  );
  assert.deepEqual(plan.groupsFirst([standalone, grouped]), [standalone, grouped]);
  const [, reused] = await Promise.all([
    plan.browser({ command: [...command, '--two'] }, run),
    plan.browser(standalone, run),
  ]);
  assert.deepEqual(reused.reusedFrom, file);
  assert.deepEqual((await plan.browser({ command }, run)).reusedFrom, file);
  await plan.browser({ command, environment: { CI: 'true' } }, run);
  await plan.browser({ command: [...command, '--reverse-fixture-scenarios'] }, run);
  writeFileSync(path, 'changed');
  await plan.browser({ command }, run);
  assert.equal(calls, 5);
});

test('shared Flow edits select feature regressions and retain explicit failed suites', () => {
  const target = 'HEAD';
  const selected = (paths, jobs = []) => {
    const records = affectedCIRecords(process.cwd(), { head: target, target }, paths, jobs);
    return records.checks.map((item) => item.path);
  };
  const changes = [
    'scripts/flow-browser.mjs',
    'scripts/browser-scenario-policy.mjs',
    'scripts/factory-ui/flow-ui.js',
    'scripts/factory-ui/sidebar-files-ui.js',
  ];
  const discuss = '.github/pr-repair-tests/flow-inbox-discuss-pause.json';
  assert.ok(selected(changes).includes('.github/pr-repair-tests/flow-interface-state.json'));
  assert.ok(!selected(changes).includes(discuss));
  assert.ok(selected(['scripts/factory-ui/project-discuss-ui.js']).includes(discuss));
  assert.ok(selected(['scripts/flow-browser-fixture.mjs']).includes(discuss));
  assert.ok(selected(changes, [{ name: 'Flow browser (1b/2)' }]).includes(discuss));
});

test('GitHub failure stops dispatch and drains running compatibility checks', async () => {
  const { monitorVerification, verificationPlan } = await import('./factory-ui/verification-plan.mjs');
  const failure = Error('GitHub failed');
  const started = [];
  const drained = [];
  const checks = Array.from({ length: 6 }, () => ({ command: ['node', '--test', 'example.mjs'] }));
  await assert.rejects(
    monitorVerification(
      new AbortController().signal,
      async () => failure,
      (signal) =>
        verificationPlan({}, null, 2).run(checks, signal, async (_, index) => {
          started.push(index);
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
          drained.push(index);
        }),
      1
    ),
    failure
  );
  assert.deepEqual(started, [0, 1]);
  assert.deepEqual(drained, [0, 1]);
});

test('pending compatibility defers a standalone focused command but requires its result at reconciliation', async (t) => {
  const { focusedReplayKey } = await import('./factory-ui/flow-focused-evidence.mjs');
  const fixture = gitFixture(t, 'pending-standalone-');
  const target = commit(fixture, 'README.md', 'base');
  const path = 'scripts/demo-recovery.check.mjs';
  const head = commit(fixture, path, '');
  const ctx = { signal: new AbortController().signal, onProgress() {} };
  const pendingFocused = new Set([focusedReplayKey({ command: ['node', '--test', path] })]);
  let calls = 0;
  const run = (localOnly) =>
    runMergeCompatibility(
      ctx,
      { checkout: fixture.root, pendingFocused, localOnly, preparedChecks: new Map() },
      join(fixture.root, 'evidence'),
      head,
      { head, target },
      async () => {
        calls++;
      }
    );
  await run(() => true);
  assert.equal(calls, 0);
  await run();
  assert.equal(calls, 1);
});

test('pending compatibility results survive final reconciliation only with intact files', async (t) => {
  const fixture = gitFixture(t, 'prepared-compatibility-');
  const target = commit(fixture, 'README.md', 'base');
  const head = commit(fixture, manifest, JSON.stringify(record));
  const ctx = { signal: new AbortController().signal, onProgress() {} };
  const preparedChecks = new Map();
  let calls = 0;
  const execute = async ({ log }) => {
    calls++;
    writeFileSync(log, cases.map((name, i) => 'ok ' + (i + 1) + ' - ' + name).join('\n') + '\n');
    return 0;
  };
  const run = (localOnly) =>
    runMergeCompatibility(
      ctx,
      { checkout: fixture.root, localOnly, preparedChecks },
      join(fixture.root, localOnly ? 'early' : 'final'),
      head,
      { head, target },
      execute
    );
  await run(() => true);
  assert.equal(calls, 1);
  await run();
  assert.equal(calls, 1);
  writeFileSync([...preparedChecks.values()][0].log, 'corrupt');
  await run();
  assert.equal(calls, 2);
});

test('independent focused and compatibility work overlap within the worker budget and drain on failure', async () => {
  const { prepareIndependentChecks, scheduledChecks } = await import('./factory-ui/verification-plan.mjs');
  const { repairIdentity } = await import('./verify-test-results.mjs');
  const controller = new AbortController();
  const calls = [];
  const items = ['short', 'long', 'failed'].map((name, index) => ({
    command: ['node', '--test', name],
    estimatedSeconds: index + 1,
  }));
  const history = new Map([[repairIdentity(items[2]), { passed: false, runtimeMs: 1 }]]);
  assert.deepEqual(
    scheduledChecks(items, history).map((x) => x.command.at(-1)),
    ['failed', 'long', 'short']
  );
  const failure = Error('regression');
  await assert.rejects(
    prepareIndependentChecks(
      controller.signal,
      async (signal) => {
        calls.push('focused');
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        calls.push('drained');
      },
      async (_, pool) => {
        calls.push(pool.width);
        throw failure;
      },
      4
    ),
    failure
  );
  assert.deepEqual(calls, ['focused', 4, 'drained']);
  assert.equal(controller.signal.aborted, false);
});
