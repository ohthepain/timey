import { posix } from 'node:path';
import ts from 'typescript';
import { git, requireThat } from './common.mjs';

const verifier = 'scripts/verify.mjs';
const runner = 'scripts/verify-process.mjs';
const controls = [
  '.github/workflows/test.yml',
  '.github/actions/verify-suite',
  '.npmrc',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'package.json',
  verifier,
  runner,
  'scripts/verify-ci-suites.mjs',
  'scripts/verify-scope.mjs',
  'scripts/verify-work-sharing.mjs',
  'scripts/verify-work-merge.mjs',
  'scripts/browser-scenario-policy.mjs',
  'scripts/audit-result.mjs',
  'scripts/format-files.mjs',
  'scripts/verify-test-results.mjs',
  'scripts/verify-preflight.mjs',
  'scripts/node-test-reporter-options.mjs',
];

function parse(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  requireThat(!file.parseDiagnostics.length, 'Cannot parse ' + path);
  return file;
}

function packageControls(source) {
  const { scripts, ...settings } = JSON.parse(source);
  return JSON.stringify([settings, scripts['test:factory'], scripts['pretest:factory'], scripts['posttest:factory']]);
}

// The compatibility replay cannot run in CI. Keep its guard and every other call intact.
function ciSource(source) {
  const file = parse(verifier, source);
  const excluded = [];
  function visit(node) {
    if (ts.isIfStatement(node) && /^!auditOnly\s*&&\s*!ciSuite\s*&&/.test(node.expression.getText(file)))
      excluded.push(node.thenStatement);
    else ts.forEachChild(node, visit);
  }
  visit(file);
  for (const node of excluded.reverse()) source = source.slice(0, node.getStart(file)) + source.slice(node.end);
  source = source.replace('delete isolatedEnv.TIMEY_RETRO_CANDIDATE;\n', '');
  const helper = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'affectedEnvironment');
  if (helper) {
    const rest = source.replace(helper.getText(file) + '\n\n', '');
    if (!rest.includes('affectedEnvironment')) return rest;
  }
  return source;
}

// CI never opts into hard timeouts or consumes the cleanup diagnostic.
function processSource(source) {
  return source
    .replace('timeoutMs, hardTimeout = false, streamOutput', 'timeoutMs, streamOutput')
    .replace("      if (hardTimeout && result.timedOut) return terminate('SIGKILL');\n", '')
    .replace(
      'if (cleanupFailed) {\n        result.cleanupFailed = true;\n        appendFileSync(log, result.error);\n      }',
      'if (cleanupFailed) appendFileSync(log, result.error);'
    );
}

function equivalent(path, read) {
  const normalize = new Map([
    [verifier, ciSource],
    [runner, processSource],
    ['package.json', packageControls],
  ]).get(path);
  return normalize && normalize(read(0)) === normalize(read(1));
}

export function checkControls(root, from, to) {
  const paths = git(root, 'diff', '--no-renames', '--name-only', from, to, '--', ...controls)
    .split('\n')
    .filter(Boolean);
  for (const path of paths) {
    const reason = 'The trusted workflow or verification commands changed on the target. ' + path;
    try {
      requireThat(
        equivalent(path, (i) => git(root, 'show', [from, to][i] + ':' + path)),
        reason
      );
    } catch {
      throw Error(reason);
    }
  }
  return paths.some((path) => path !== 'package.json');
}

function helperImports(root, from, path) {
  const source = git(root, 'show', from + ':' + path);
  return ts
    .preProcessFile(source, true, true)
    .importedFiles.filter(({ fileName }) => fileName.startsWith('.'))
    .map(({ fileName }) => posix.join(posix.dirname(path), fileName))
    .filter((name) => !name.startsWith('scripts/factory-ui/') || /fixture|helper/.test(name));
}

export function checkHelpers(root, from, to, suites) {
  const paths = new Set(suites);
  for (const path of paths) helperImports(root, from, path).forEach((name) => paths.add(name));
  suites.forEach((suite) => paths.delete(suite));
  if (!paths.size) return;
  const drift = git(root, 'diff', '--name-only', from, to, '--', ...paths);
  requireThat(!drift, 'Shared test helper or fixture coverage changed. ' + drift);
}

export function standaloneTest(statement) {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  return isTestCall(statement.expression);
}
function isTestCall(call) {
  return ts.isIdentifier(call.expression) && call.expression.text === 'test' && testArguments(call.arguments);
}

function testArguments(args) {
  const [name, body] = args;
  return (
    args.length === 2 && ts.isStringLiteralLike(name) && (ts.isArrowFunction(body) || ts.isFunctionExpression(body))
  );
}

function appendedTests(path, before, after) {
  if (!after.startsWith(before + '\n')) return false;
  const original = parse(path, before);
  const current = parse(path, after);
  const additions = current.statements.slice(original.statements.length);
  return additions.length > 0 && additions[0].getStart(current) > before.length && additions.every(standaloneTest);
}

export function checkSuites(root, from, to, suites) {
  if (from === to) return false;
  checkHelpers(root, from, to, suites);
  const changed = git(root, 'diff', '--no-renames', '--name-only', from, to, '--', ...suites);
  if (!changed) return false;
  for (const suite of changed.split('\n')) {
    const before = git(root, 'show', from + ':' + suite);
    const after = git(root, 'show', to + ':' + suite);
    requireThat(appendedTests(suite, before, after), 'The repair or tested coverage changed on the target. ' + suite);
  }
  return true;
}
