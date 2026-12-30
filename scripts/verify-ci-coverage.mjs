import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { serialize, deserialize } from 'node:v8';
import { stripTypeScriptTypes } from 'node:module';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mergeProcessCovs } from '@bcoe/v8-coverage';
import { createCoverageMap } from '@vitest/istanbul-lib-coverage';
import { createAsync, createContext } from '@vitest/istanbul-lib-report';
import convert from 'ast-v8-to-istanbul';
import { parseAst, transformWithOxc } from 'vite';
import { ciSuites } from './verify-ci-suites.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [input, output, prepare] = process.argv.slice(2);
const maps = [];
const suiteResults = JSON.parse(process.env.SUITES || '{}');
const readJson = (filename) => JSON.parse(readFileSync(filename, 'utf8'));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const revision = git('rev-parse', 'HEAD').trim();
const files = new Set(
  git('ls-files', '-z', '--', 'src', 'domain', 'scripts')
    .split('\0')
    .filter(
      (file) =>
        /\.(?:[cm]?js|jsx|tsx?)$/.test(file) &&
        !/(?:^|\/)(?:node_modules|__tests__|test|fixtures)(?:\/|$)/.test(file) &&
        !/^scripts\/(?:flow-browser[-.]|[^/]*-browser(?:-fixture)?\.mjs$)/.test(file) &&
        !/\.(?:test|check|spec|gen|config|d)\.[^/]+$/.test(file)
    )
);
const coverage = createCoverageMap({});

function trackedSource(path, snapshot) {
  const filename = path.startsWith('file:') ? fileURLToPath(path) : path;
  const file = relative(snapshot, resolve(snapshot, filename));
  return files.has(file) ? file : undefined;
}

function mergeCoverage(map, snapshot) {
  let matched = 0;
  for (const [path, entry] of Object.entries(map)) {
    const file = trackedSource(path, snapshot);
    if (!file) continue;
    coverage.addFileCoverage({ ...entry, path: file });
    matched++;
  }
  return matched;
}

async function convertScript(file, source, functions, sourceMap, snapshot) {
  const url = pathToFileURL(join(snapshot, file)).href;
  const map = await convert({ code: source, ast: parseAst(source), coverage: { url, functions }, sourceMap });
  if (prepare) maps.push(map);
  else mergeCoverage(map, snapshot);
}

function coverageFiles(directory) {
  return existsSync(directory) ? readdirSync(directory).filter((file) => file.endsWith('.json')) : [];
}

function readScripts(filename, snapshot) {
  return readJson(filename).result.filter(({ url }) => url.startsWith('file:') && trackedSource(url, snapshot));
}

async function mergeNodeCoverage(filenames, snapshot) {
  const { result: nodeScripts } = mergeProcessCovs(
    filenames.map((filename) => ({ result: readScripts(filename, snapshot) }))
  );
  for (const { url, functions } of nodeScripts) {
    const file = trackedSource(url, snapshot);
    const original = readFileSync(join(root, file), 'utf8');
    const source = file.endsWith('.ts') ? stripTypeScriptTypes(original) : original;
    await convertScript(file, source, functions, undefined, snapshot);
  }
  return nodeScripts.length;
}

async function mergeBrowserCoverage(filenames, snapshot) {
  const browserScripts = filenames.flatMap((filename) => readScripts(filename, snapshot));
  for (const { url, functions, source, sourceMap } of browserScripts) {
    const file = trackedSource(url, snapshot);
    const code = source ?? readFileSync(join(root, file), 'utf8');
    await convertScript(file, code, functions, sourceMap, snapshot);
  }
  return browserScripts.length;
}

function isBrowserFile(filename) {
  return basename(filename).startsWith('browser-');
}

function mergeVitestCoverage(directory, snapshot) {
  const report = join(directory, 'vitest', 'coverage-final.json');
  if (!existsSync(report)) return 'Missing Vitest coverage';
  return mergeCoverage(readJson(report), snapshot) ? 'Collected' : 'Missing Vitest source coverage';
}

async function mergeRuntimeCoverage(directory, snapshot, expectsBrowser) {
  const nodeDirectory = join(directory, 'node');
  const filenames = coverageFiles(nodeDirectory).map((file) => join(nodeDirectory, file));
  const browserFiles = coverageFiles(directory).map((file) => join(directory, file));
  const node = await mergeNodeCoverage(
    filenames.filter((file) => !isBrowserFile(file)),
    snapshot
  );
  const browser = await mergeBrowserCoverage([...filenames, ...browserFiles].filter(isBrowserFile), snapshot);
  if (!node) return 'Missing Node coverage';
  if (expectsBrowser && !browser) return 'Missing Chromium coverage';
  return 'Collected';
}

function suiteSnapshot(directory) {
  const manifest = join(directory, 'snapshot.json');
  if (!existsSync(manifest)) return;
  const { root: snapshot, revision: candidate } = readJson(manifest);
  if (candidate !== revision || !isAbsolute(snapshot)) throw Error('Coverage is from a different checkout');
  return snapshot;
}

function readPreparedReports(path) {
  if (!existsSync(path)) return;
  try {
    return deserialize(readFileSync(path));
  } catch (error) {
    console.warn('Reading raw coverage after a prepared report failed to load:', error.message);
  }
}

function preparedCoverage(directory, snapshot) {
  const reports = readPreparedReports(join(directory, 'factory.v8'));
  if (!reports?.length) return false;
  for (const report of reports) mergeCoverage(report, snapshot);
  return true;
}

async function collectSuite(name, checks) {
  const directory = join(input, name);
  const snapshot = suiteSnapshot(directory);
  if (!snapshot) return name === 'early' ? 'Optional' : 'Missing';
  if (checks.includes('tests')) return mergeVitestCoverage(directory, snapshot);
  return collectRuntime(name, directory, snapshot, checks);
}

function collectRuntime(name, directory, snapshot, checks) {
  if (ciSuites[name].factoryShard && preparedCoverage(directory, snapshot)) return 'Collected';
  return mergeRuntimeCoverage(
    directory,
    snapshot,
    checks.some((check) => check.endsWith('-browser'))
  );
}

async function addUncoveredSources() {
  const covered = new Set(coverage.files());
  for (const file of files) {
    if (covered.has(file)) continue;
    const path = join(root, file);
    const source = readFileSync(path, 'utf8');
    if (/\.(?:ts|tsx|jsx)$/.test(file)) {
      const { code, map } = await transformWithOxc(source, path, { sourcemap: true, jsx: { runtime: 'automatic' } });
      await convertScript(file, code, [], map, root);
    } else {
      await convertScript(file, source, [], undefined, root);
    }
  }
}

if (prepare) {
  const directory = join(input, prepare);
  const snapshot = suiteSnapshot(directory);
  if (!snapshot || !ciSuites[prepare].factoryShard) throw Error('Expected a Factory coverage snapshot.');
  const status = await mergeRuntimeCoverage(directory, snapshot, false);
  if (status !== 'Collected') throw Error(status);
  // Keep the original merge order and Infinity end columns, which JSON turns into null.
  writeFileSync(output, serialize(maps));
  process.exit(0);
}

const rows = [];
for (const [name, { checks }] of Object.entries(ciSuites)) {
  const status = await collectSuite(name, checks).catch((error) => {
    console.warn(`Could not read all coverage for ${name}: ${error.message}`);
    return 'Collector error';
  });
  const result = suiteResults[name]?.result;
  rows.push({ name, status: result && result !== 'success' ? `Suite ${result}. ${status}` : status });
}

await addUncoveredSources();
const context = createContext({
  dir: output,
  coverageMap: coverage,
  sourceFinder: (file) => readFileSync(join(root, file), 'utf8'),
});
for (const type of ['html', 'json-summary', 'lcovonly']) {
  const reporter = await createAsync(type);
  reporter.execute(context);
}

const summary = coverage.getCoverageSummary().toJSON();
const complete = rows.every(({ status }) => status === 'Collected' || status === 'Optional');
const markdown = [
  '## JavaScript and TypeScript coverage',
  '',
  complete ? 'All Verify test suites contributed coverage.' : 'Coverage is incomplete. See the suite results below.',
  '',
  '| Metric | Covered | Total | Coverage |',
  '| --- | ---: | ---: | ---: |',
  ...['lines', 'branches', 'functions', 'statements'].map((name) => {
    const { covered, total, pct } = summary[name];
    return `| ${name} | ${covered} | ${total} | ${pct}% |`;
  }),
  '',
  '| Verify suite | Coverage |',
  '| --- | --- |',
  ...rows.map(({ name, status }) => `| ${name} | ${status} |`),
  '',
  'Download the `verify-coverage` artifact and open `index.html` for the file-level report.',
  '',
].join('\n');
console.log(markdown);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
