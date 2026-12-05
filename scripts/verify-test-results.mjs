import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const replayValues = {
  TIMEY_FLOW_BROWSER_CLASSIC_SCROLLBAR: ['1'],
  TIMEY_FLOW_BROWSER_FIXTURE: ['delayed-work-admission', 'missed-conversation-notification'],
  CI: ['true'],
};
const replayNodeOption =
  /^--(?:no-warnings|max[-_]old[-_]space[-_]size=\d+|test-concurrency=\d+|test-reporter=(?:spec|tap|dot)|test-reporter-destination=(?:stdout|stderr))$/;

export function replayEnvironment(env = {}) {
  const saved = Object.fromEntries(
    Object.entries(replayValues).flatMap(([key, values]) => (values.includes(env[key]) ? [[key, env[key]]] : []))
  );
  if (typeof env.NODE_OPTIONS === 'string')
    saved.NODE_OPTIONS = env.NODE_OPTIONS.split(/\s+/)
      .filter((option) => replayNodeOption.test(option))
      .join(' ');
  return saved;
}

export function browserFixtureArgs(args, environment) {
  if (args[0] !== 'scripts/flow-browser.mjs') return args;
  if (!needsBrowserFixture(environment)) return args;
  return ['--import', fileURLToPath(new URL('./flow-browser-replay-fixture.mjs', import.meta.url)), ...args];
}

function needsBrowserFixture(env = {}) {
  return env.TIMEY_FLOW_BROWSER_FIXTURE || env.TIMEY_FLOW_BROWSER_CLASSIC_SCROLLBAR === '1';
}

export function hasNodeReporter(args, options = '') {
  return options.includes('--test-reporter=') || args.some((arg) => arg.startsWith('--test-reporter='));
}

function nodeReporterTokenCount(token) {
  const [name, value] = token.replaceAll('"', '').split('=', 2);
  if (!/^--test[-_]reporter(?:[-_]destination)?$/.test(name)) return 0;
  return value === undefined ? 2 : 1;
}

export function withoutNodeReporters(options = '') {
  const tokens = Array.from(options.matchAll(/(?:[^\s"\\]|\\.|"(?:[^"\\]|\\.)*")+/g), ([token]) => token);
  const retained = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const reporterTokens = nodeReporterTokenCount(token);
    if (reporterTokens) index += reporterTokens - 1;
    else retained.push(token);
  }
  return retained.length === tokens.length ? options : retained.join(' ');
}

export function ciResultEnvironment(ciSuite, name, env, snapshot, dir) {
  if (!ciSuite || !['factory', 'timey-browser'].includes(name)) return env;
  const reporter = join(snapshot, 'scripts', 'ci-test-result-reporter.mjs');
  const destination = join(dir, 'test-results.ndjson');
  return {
    ...env,
    NODE_OPTIONS: [
      withoutNodeReporters(env.NODE_OPTIONS),
      '--test-reporter=spec --test-reporter-destination=stdout',
      `--test-reporter="${reporter}" --test-reporter-destination="${destination}"`,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

export function ciTestArguments(ciSuite, dir) {
  return ciSuite
    ? ['--reporter=default', '--reporter=json', '--outputFile.json=' + join(dir, 'vitest-results.json')]
    : [];
}

function jsonAt(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

export function nodeResults(dir) {
  const path = join(dir, 'test-results.ndjson');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function flowResults(output, shard) {
  const report = jsonAt(join(output, 'results.json'));
  return (report?.results ?? []).map(({ name, passed }) => ({
    id: name,
    suite: 'scripts/flow-browser.mjs',
    name,
    status: passed ? 'passed' : 'failed',
    shard,
  }));
}

export function viteResults(dir, snapshot) {
  const report = jsonAt(join(dir, 'vitest-results.json'));
  if (!report) return [];
  const root = realpathSync(snapshot);
  return (report.testResults ?? []).flatMap(({ name, assertionResults }) => {
    const suite = isAbsolute(name) ? relative(root, name) : name;
    return assertionResults
      .filter(({ status }) => ['passed', 'failed'].includes(status))
      .map(({ fullName, status }) => ({ id: suite + ':' + fullName, suite, name: fullName, status }));
  });
}

export function publishCITestResults({ configuration, dir, output, snapshot, reportDir }) {
  try {
    const browser = flowResults(join(output, 'flow')).map((test) => ({ ...test, suite: 'Factory browser' }));
    const tests = [...nodeResults(dir), ...browser, ...viteResults(dir, snapshot)];
    if (!tests.length) return;
    writeFileSync(
      join(reportDir, 'factory-test-results.json'),
      JSON.stringify({ version: 1, configuration, tests }) + '\n'
    );
  } catch (error) {
    console.warn('Could not preserve individual test results: ' + error.message);
  }
}

export function publishLocalFailures({ file, dir, snapshot, browserRuns }) {
  const results = [...nodeResults(dir), ...viteResults(dir, snapshot)];
  for (const [path, shard] of browserRuns)
    results.push(...flowResults(path, shard).map((test) => ({ ...test, name: 'Browser scenario ' + test.name })));
  writeFileSync(file, JSON.stringify(results.filter(({ status }) => status === 'failed')) + '\n');
}
