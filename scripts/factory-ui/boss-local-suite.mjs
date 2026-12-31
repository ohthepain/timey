import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { hostname, release, tmpdir, version } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import {
  bossBrowserChecks,
  bossCompatibilityChecks,
  bossStartupCheck,
  bossStartupRecord,
  localDeliveryChecks,
  prRepairPaths,
  prRepairRecordPath,
} from '../verify-ci-suites.mjs';
import { flowBrowserScenarioNames, flowBrowserSmokeArgs, flowBrowserSmokeCases } from '../browser-scenario-policy.mjs';
import { cleanEnvironment, digest, git, writeJson } from './common.mjs';
import { deliveryManifest } from './shared-delivery.mjs';
import { bossCompatibilityArgs, stackVerificationArgs, workVerificationScript } from './flow-verification.mjs';

const schema = 1;
const browserPreflights = bossBrowserChecks.map(([name]) => name);
const preflightRecords = [bossStartupRecord, ...bossBrowserChecks.map(([, record]) => record)];

function fileStamp(path) {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    return [realpathSync(path), dev, ino, size, mtimeNs, ctimeNs].map(String);
  } catch {
    return null;
  }
}

function chromeStamp(path) {
  if (!existsSync(path)) return null;
  const { dev, ino, mode, mtimeNs } = statSync(path, { bigint: true });
  // Launching Chrome on macOS can update its ctime without changing the executable.
  return [realpathSync(path), dev, ino, mode, mtimeNs, digest(readFileSync(path))].map(String);
}

function executableStamp(tool, cwd, path) {
  for (const dir of path.split(delimiter)) {
    const candidate = resolve(cwd, dir, tool);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return fileStamp(candidate);
    } catch {}
  }
  return null;
}

function runnerSources() {
  const dir = dirname(workVerificationScript);
  return readdirSync(dir)
    .filter((name) => /^(?:verify(?:-[\w-]+)?|format-files|audit-result|browser-scenario-policy)\.mjs$/.test(name))
    .sort()
    .map((name) => [name, digest(readFileSync(join(dir, name)))]);
}

function preflightInputs(checkout) {
  const installed = dirname(dirname(workVerificationScript));
  return preflightRecords.map((name) => {
    const record = prRepairRecordPath(name);
    const candidate = join(checkout, record);
    const path = existsSync(candidate) ? candidate : join(installed, record);
    return [record, digest(readFileSync(path))];
  });
}

function runtimeFiles(checkout, env) {
  const chrome = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/opt/google/chrome/chrome'];
  if (env.HOME) chrome.push(join(env.HOME, chrome[0].slice(1)));
  const modules = join(checkout, 'node_modules');
  return [
    ...['git', 'pnpm', 'node'].map((tool) => executableStamp(tool, checkout, env.PATH ?? '/usr/bin:/bin')),
    ...[process.execPath, join(modules, '.pnpm/lock.yaml'), join(modules, '.modules.yaml')].map(fileStamp),
    ...chrome.map(chromeStamp),
    ...['vp', 'tsc', 'fallow'].map((tool) => fileStamp(join(modules, '.bin', tool))),
    env.TIMEY_FALLOW_COMMAND && executableStamp(env.TIMEY_FALLOW_COMMAND, checkout, env.PATH ?? '/usr/bin:/bin'),
  ];
}

function verificationInputs(checkout, inputs) {
  try {
    const env = cleanEnvironment();
    // This variable selects the destination for telemetry, not the tests to run.
    delete env.TIMEY_FACTORY_LOCAL_RESULTS;
    env.TMPDIR = realpathSync.native(tmpdir());
    const runtime = {
      checkout: realpathSync(checkout),
      host: [hostname(), process.platform, process.arch, release(), version()],
      node: process.versions,
      git: git(checkout, 'config', '--list', '--null'),
      environment: Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
      files: runtimeFiles(checkout, env),
      runner: runnerSources(),
      ...(inputs.affectedReplay !== undefined && { preflight: preflightInputs(checkout) }),
    };
    return {
      ...inputs,
      fallow: ['1', 'true'].includes(env.TIMEY_FALLOW_ENFORCE),
      environment: digest(JSON.stringify(runtime)),
    };
  } catch {
    // When the runner cannot identify its inputs, execute the suite normally.
  }
}

export function bossSuiteInputs({ checkout }, { tree, target }, scope) {
  return verificationInputs(checkout, {
    scope,
    tree,
    target,
    command: [process.execPath, ...stackVerificationArgs(target, true)],
    affectedReplay: prRepairPaths.some((path) => existsSync(join(checkout, path))),
  });
}

export function sharedSuiteInputs(workspace, candidate, group) {
  if (!group?.pr?.pr || group.members.length < 2) return;
  const manifest = digest(JSON.stringify(deliveryManifest(group)));
  return bossSuiteInputs(workspace, candidate, ['shared', group.pr.pr, manifest, candidate.head]);
}

export function bossCompatibilityInputs({ checkout }, { head, tree, target }, scope) {
  return verificationInputs(checkout, {
    scope,
    head,
    tree,
    target,
    command: [process.execPath, ...bossCompatibilityArgs(target)],
  });
}

function receiptPath({ checkout }, head, target) {
  return join(checkout, '.issues/evidence/boss-local-suite', head + '-' + target + '.json');
}

function complete({ startedAt, finishedAt }) {
  return Date.parse(startedAt) <= Date.parse(finishedAt);
}

function completedCheck(check, fallow) {
  const skippedFallow = check.name === 'fallow' && !fallow;
  const result = skippedFallow ? [check.skipped === true] : [check.exit === 0, !check.skipped];
  return [complete(check), check.passed === true, Array.isArray(check.command), check.command?.length, ...result].every(
    Boolean
  );
}

function completedVerification(report, head, { tree, target, command }) {
  return [
    report.revision === head,
    report.snapshot_tree === tree,
    report.base === target,
    report.checkpoint === 'verification',
    report.snapshot === 'working-tree',
    report.passed === true,
    !report.error,
    complete(report),
    JSON.stringify(report.invocation) === JSON.stringify(command),
    ['snapshot', 'execution-preflight'].every((name) => passedPhase(report, name)),
  ].every(Boolean);
}

function completeSuite(report, head, inputs) {
  if (!completedVerification(report, head, inputs)) return false;
  const { fallow, affectedReplay } = inputs;
  const checks = ['fallow', bossStartupCheck, ...browserPreflights, 'browser', ...localDeliveryChecks];
  if (report.changed_files.length) {
    checks.push('format-changed');
    if (affectedReplay) checks.push('affected-compatibility');
  }
  return [
    JSON.stringify(report.checks.map(({ name }) => name).sort()) === JSON.stringify(checks.sort()),
    report.checks.every((check) => completedCheck(check, fallow)),
  ].every(Boolean);
}

function passedPhase({ phases }, name) {
  return phases.some((phase) => [phase.name === name, phase.passed === true, complete(phase)].every(Boolean));
}

function evidenceBody({ checkout }, path) {
  const evidenceDir = realpathSync(join(checkout, '.issues/evidence'));
  if (!realpathSync(path).startsWith(evidenceDir + sep) || !lstatSync(path).isFile())
    throw Error('Boss verification evidence must be a regular file in the checkout evidence directory.');
  return readFileSync(path);
}

function verificationFiles(workspace, path, completed) {
  const body = evidenceBody(workspace, path);
  const report = JSON.parse(body);
  if (!completed(report)) throw Error('Boss verification summary is incomplete.');
  for (const check of report.checks) validateBrowserCoverage(workspace, check, report);
  const files = report.checks.flatMap(({ log, artifacts = [] }) => [
    { path: log, sha256: digest(evidenceBody(workspace, log)) },
    ...artifacts.flatMap((file) => {
      const entries = [file, file.attachmentIndex].filter(Boolean);
      for (const { path, sha256 } of entries)
        if (digest(evidenceBody(workspace, path)) !== sha256) throw Error('Boss suite artifact changed.');
      return entries;
    }),
  ]);
  return { report: { path, sha256: digest(body) }, files };
}

function browserCheckExpectation({ name, expectedCases, command }) {
  if (name === 'browser') return { command: ['node', ...flowBrowserSmokeArgs], cases: flowBrowserSmokeCases };
  if (name === 'boss-merge-browser')
    return {
      command: ['node', ...command.slice(1)],
      cases: command.map((arg) => flowBrowserScenarioNames[arg]).filter(Boolean),
    };
  if (browserPreflights.includes(name)) return preflightExpectation(command, expectedCases);
}

function preflightExpectation(command, cases) {
  if (!cases?.length) throw Error('Boss browser preflight is missing its expected cases.');
  return { command: ['node', ...command.slice(1)], cases };
}

function validateBrowserCoverage(workspace, check, { revision, snapshot_tree }) {
  const expected = browserCheckExpectation(check);
  if (!expected) return;
  const results = check.artifacts.find(({ path }) => path.endsWith(sep + 'flow' + sep + 'results.json'));
  const browser = JSON.parse(evidenceBody(workspace, results.path));
  const names = new Set(browser.results.map(({ name }) => name));
  const passed = [
    browser.passed === true,
    browser.candidate.revision === revision,
    browser.candidate.tree === snapshot_tree,
    JSON.stringify(browser.command) === JSON.stringify(expected.command),
    names.size > 0,
    expected.cases.every((name) => names.has(name)),
    browser.results.every(({ passed }) => passed === true),
  ];
  if (!passed.every(Boolean)) throw Error('Boss browser results do not cover the recorded check.');
}

export function saveBossSuite(workspace, head, inputs, attempt, evidence) {
  const path = receiptPath(workspace, head, inputs.target);
  saveVerification(workspace, path, { inputs, head, attempt }, evidence, (report) =>
    completeSuite(report, head, inputs)
  );
}

export function readBossSuite(workspace, head, inputs, attempts) {
  const path = receiptPath(workspace, head, inputs.target);
  return readVerification(workspace, path, { inputs, head }, attempts, (report) => completeSuite(report, head, inputs));
}

function saveVerification(workspace, path, receipt, evidence, completed) {
  try {
    const summary = evidence.find(({ key }) => key === 'report');
    const proof = verificationFiles(workspace, summary.path, completed);
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, { schema, ...receipt, ...proof });
  } catch {
    // A passing invocation may have incomplete retained evidence. Future attempts must rerun it.
  }
}

function readVerification(workspace, path, identity, attempts, completed) {
  try {
    const saved = JSON.parse(evidenceBody(workspace, path));
    const matches = [
      saved.schema === schema,
      attempts.includes(saved.attempt),
      Object.entries(identity).every(([key, value]) => JSON.stringify(saved[key]) === JSON.stringify(value)),
    ];
    if (!matches.every(Boolean)) return;
    const actual = verificationFiles(workspace, saved.report.path, completed);
    if (JSON.stringify(actual) === JSON.stringify({ report: saved.report, files: saved.files })) return saved;
  } catch {
    // Missing, unreadable or incomplete evidence is a cache miss.
  }
}

function compatibilityReceipt({ checkout }, inputs) {
  return join(checkout, '.issues/evidence/boss-compatibility', digest(JSON.stringify(inputs)) + '.json');
}

function completeCompatibility(report, inputs) {
  if (!completedVerification(report, inputs.head, inputs)) return false;
  const expected = ['fallow', ...bossCompatibilityChecks.map(([name]) => name)];
  if (report.changed_files.length) expected.push('format-changed');
  return [
    JSON.stringify(report.checks.map(({ name }) => name).sort()) === JSON.stringify(expected.sort()),
    report.checks.every((check) => completedCheck(check, inputs.fallow)),
    bossCompatibilityChecks.every(
      ([name, ...args]) =>
        JSON.stringify(report.checks.find((check) => check.name === name)?.command) ===
        JSON.stringify([process.execPath, ...args])
    ),
  ].every(Boolean);
}

export function saveBossCompatibility(workspace, inputs, attempt, evidence) {
  const path = compatibilityReceipt(workspace, inputs);
  saveVerification(workspace, path, { inputs, attempt }, evidence, (report) => completeCompatibility(report, inputs));
}

export function readBossCompatibility(workspace, inputs, attempts) {
  if (!inputs) return;
  const path = compatibilityReceipt(workspace, inputs);
  return readVerification(workspace, path, { inputs }, attempts, (report) => completeCompatibility(report, inputs));
}

export function affectedProof(workspace, candidate, evidence) {
  try {
    const { head, tree, target } = candidate;
    const inputs = verificationInputs(workspace.checkout, { head, tree, target });
    const path = evidence.find(({ key }) => key === 'report')?.path;
    if (![inputs, path].every(Boolean)) return;
    const proof = verificationFiles(workspace, path, (report) =>
      [
        report.revision === head,
        report.base === target,
        report.snapshot_tree === tree,
        report.checkpoint === 'work',
        report.passed === true,
        complete(report),
        passedPhase(report, 'affected-compatibility'),
        report.checks.some(({ name }) => name === 'affected-compatibility'),
        report.checks.every((check) => completedCheck(check, true)),
      ].every(Boolean)
    );
    return { inputs, ...proof };
  } catch {
    return;
  }
}
