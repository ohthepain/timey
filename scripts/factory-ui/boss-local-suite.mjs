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
import { hostname, release, version } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import {
  bossBrowserChecks,
  bossStartupCheck,
  bossStartupRecord,
  flowSuiteParts,
  localDeliveryChecks,
  prRepairPaths,
  prRepairRecordPath,
} from '../verify-ci-suites.mjs';
import { cleanEnvironment, digest, git, writeJson } from './common.mjs';
import { stackVerificationArgs, workVerificationScript } from './flow-verification.mjs';

const schema = 1;
const browserParts = new Map(flowSuiteParts);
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

export function bossSuiteInputs({ checkout }, { tree, target }, scope) {
  try {
    const env = cleanEnvironment();
    // This variable selects the destination for telemetry, not the tests to run.
    delete env.TIMEY_FACTORY_LOCAL_RESULTS;
    const runtime = {
      checkout: realpathSync(checkout),
      host: [hostname(), process.platform, process.arch, release(), version()],
      node: process.versions,
      git: git(checkout, 'config', '--list', '--null'),
      environment: Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
      files: runtimeFiles(checkout, env),
      runner: runnerSources(),
      preflight: preflightInputs(checkout),
    };
    return {
      scope,
      tree,
      target,
      command: [process.execPath, ...stackVerificationArgs(target, true)],
      affectedReplay: prRepairPaths.some((path) => existsSync(join(checkout, path))),
      fallow: ['1', 'true'].includes(env.TIMEY_FALLOW_ENFORCE),
      environment: digest(JSON.stringify(runtime)),
    };
  } catch {
    // When the runner cannot identify its inputs, execute the suite normally.
  }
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

function completeSuite(report, head, { tree, target, command, fallow, affectedReplay }) {
  const identity = [
    report.revision === head,
    report.snapshot_tree === tree,
    report.base === target,
    report.checkpoint === 'verification',
    report.snapshot === 'working-tree',
    report.passed === true,
    !report.error,
    complete(report),
    JSON.stringify(report.invocation) === JSON.stringify(command),
  ];
  if (!identity.every(Boolean)) return false;
  const checks = [
    'fallow',
    bossStartupCheck,
    ...browserPreflights,
    ...flowSuiteParts.map(([name]) => name),
    ...localDeliveryChecks,
  ];
  if (report.changed_files.length) {
    checks.push('format-changed');
    if (affectedReplay) checks.push('affected-compatibility');
  }
  return [
    JSON.stringify(report.checks.map(({ name }) => name).sort()) === JSON.stringify(checks.sort()),
    report.checks.every((check) => completedCheck(check, fallow)),
    ['snapshot', 'execution-preflight'].every((name) => passedPhase(report, name)),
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

function suiteFiles(workspace, path, head, inputs) {
  const body = evidenceBody(workspace, path);
  const report = JSON.parse(body);
  if (!completeSuite(report, head, inputs)) throw Error('Boss verification summary is incomplete.');
  for (const check of report.checks) validateBrowserCoverage(workspace, check, report);
  const files = report.checks.flatMap(({ log, artifacts = [] }) => [
    { path: log, sha256: digest(evidenceBody(workspace, log)) },
    ...artifacts.map((file) => {
      if (digest(evidenceBody(workspace, file.path)) !== file.sha256) throw Error('Boss suite artifact changed.');
      return file;
    }),
  ]);
  return { report: { path, sha256: digest(body) }, files };
}

function browserCheckExpectation({ name, expectedCases, command }) {
  const part = browserParts.get(name);
  if (part) return { command: ['node', 'scripts/flow-browser.mjs', '--ci-part=' + part], cases: [] };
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
  try {
    const path = receiptPath(workspace, head, inputs.target);
    const summary = evidence.find(({ key }) => key === 'report');
    const proof = suiteFiles(workspace, summary.path, head, inputs);
    mkdirSync(dirname(path), { recursive: true });
    writeJson(path, { schema, inputs, head, attempt, ...proof });
  } catch {
    // A passing invocation may have incomplete retained evidence. Future attempts must rerun it.
  }
}

export function readBossSuite(workspace, head, inputs, attempts) {
  try {
    const path = receiptPath(workspace, head, inputs.target);
    const saved = JSON.parse(evidenceBody(workspace, path));
    const matches = [
      saved.schema === schema,
      saved.head === head,
      attempts.includes(saved.attempt),
      JSON.stringify(saved.inputs) === JSON.stringify(inputs),
    ];
    if (!matches.every(Boolean)) return;
    const actual = suiteFiles(workspace, saved.report.path, head, inputs);
    if (JSON.stringify(actual) === JSON.stringify({ report: saved.report, files: saved.files })) return saved;
  } catch {
    // Missing, unreadable or incomplete evidence is a cache miss.
  }
}
