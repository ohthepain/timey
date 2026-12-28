import ts from 'typescript';
import { standaloneTest } from './repair-equivalence.mjs';
import { stripVTControlCharacters } from 'node:util';
import { requireThat } from './common.mjs';

function lines(log) {
  return stripVTControlCharacters(log)
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, '')
    .replaceAll('\r', '');
}

function single(text, pattern, label) {
  const matches = [...text.matchAll(pattern)];
  requireThat(matches.length === 1, 'Missing or ambiguous ' + label + ' in job log.');
  return matches[0][1];
}

export function testedCheckout(log) {
  return single(lines(log), /^\[command\].*git log -1 --format=%H\n([a-f0-9]{40})$/gm, 'tested checkout');
}

function executions(output, status) {
  const names = new Map();
  for (const [, mark, name] of output.matchAll(/^ *(✔|✖) (.+) \([\d.]+ms\)$/gm)) {
    if (mark === status) names.set(name, (names.get(name) ?? 0) + 1);
  }
  return names;
}

function shardLog(log) {
  const text = lines(log);
  const shard = single(
    text,
    /^START factory: env TIMEY_FACTORY_TEST_SHARD=(\d+\/\d+) pnpm run test:factory$/gm,
    'Factory shard'
  );
  const run = text.slice(text.indexOf('START factory:'));
  const [output, summary, extra] = run.split(/^ℹ tests /m);
  requireThat(extra === undefined, 'Ambiguous Factory test summary.');
  requireThat(summary, 'Missing Factory test summary.');
  const count = (key) => Number(single(summary, new RegExp('^ℹ ' + key + ' (\\d+)$', 'gm'), key));
  const passed = executions(output, '✔');
  const failed = executions(output, '✖');
  const total = (names) => [...names.values()].reduce((a, b) => a + b, 0);
  requireThat(total(passed) === count('pass') && total(failed) === count('fail'), 'Incomplete Factory test results.');
  requireThat(
    Number(summary.split('\n')[0]) === total(passed) + total(failed) + count('skipped') &&
      !count('cancelled') &&
      !count('todo'),
    'Incomplete Factory shard.'
  );
  const skipped = new Set([...output.matchAll(/^ *﹣ (.+) \([\d.]+ms\) # SKIP.*$/gm)].map(([, name]) => name));
  return {
    shard,
    passed,
    failed,
    skipped,
    summary,
    command: single(output, /^\$ node --test (.+)$/gm, 'test command'),
  };
}

function failures(summary) {
  const details = summary.split('✖ failing tests:')[1] ?? summary;
  return [...details.matchAll(/^test at (scripts\/[\w/-]+\.check\.mjs):(\d+):1\n✖ (.+) \([\d.]+ms\)$/gm)].map(
    ([, suite, line, test]) => ({ suite, line: Number(line), test })
  );
}

function declaredTest(statement, file) {
  const call = statement.expression;
  if (!ts.isCallExpression(call)) return;
  if (call.expression.getText(file) !== 'test') return;
  const [name = call] = call.arguments;
  if (ts.isStringLiteralLike(name)) return name.text;
}

function fixtureMethods(file) {
  const methods = [];
  function visit(node) {
    if (ts.isMethodDeclaration(node) && node.body && ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Async)
      methods.push(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return methods;
}

function normalizedSuite(file, stubs) {
  let text = file.text;
  const methods = fixtureMethods(file);
  for (const index of stubs.toReversed()) {
    const method = methods[index];
    requireThat(method, 'Removed fixture method in ' + file.fileName);
    requireThat(
      !/\b(skip|only|todo|assert|mock)\b/.test(method.getText(file)),
      'Changed fixture coverage in ' + file.fileName
    );
    text =
      text.slice(0, method.getStart(file)) + 'async ' + method.name.getText(file) + '() {}' + text.slice(method.end);
  }
  return ts.createSourceFile(file.fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
}

function bindings(statement, file) {
  const { importClause = {} } = statement;
  const imports = importClause.namedBindings;
  if (!imports || !ts.isNamedImports(imports) || importClause.name) return [];
  return imports.elements.map((name) => name.getText(file));
}

function suiteEvidence(source, suite) {
  const file = ts.createSourceFile(suite, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  requireThat(!file.parseDiagnostics.length, 'Cannot parse ' + suite);
  const tests = new Map();
  for (const statement of file.statements.filter(ts.isExpressionStatement)) {
    const test = declaredTest(statement, file);
    if (!test) continue;
    const line = file.getLineAndCharacterOfPosition(statement.getStart(file)).line + 1;
    tests.set(test, tests.has(test) ? null : line);
  }
  return { file, tests };
}

function suiteStatements(file, stubs) {
  const normalized = normalizedSuite(file, stubs);
  const imports = new Set();
  const body = [];
  for (const statement of normalized.statements) {
    const names = ts.isImportDeclaration(statement) ? bindings(statement, normalized) : [];
    if (names.length) names.forEach((name) => imports.add(statement.moduleSpecifier.text + '#' + name));
    else body.push(statement);
  }
  return { imports, body, normalized };
}

function preserveStatements(before, after, stubs) {
  const original = suiteStatements(before, stubs);
  const repaired = suiteStatements(after, stubs);
  const reason = 'Changed or weakened coverage in ' + before.fileName;
  for (const name of original.imports) requireThat(repaired.imports.has(name), reason);
  original.body.forEach((statement, index) => {
    requireThat(statement.getText(original.normalized) === repaired.body[index]?.getText(repaired.normalized), reason);
  });
  requireThat(repaired.body.slice(original.body.length).every(standaloneTest), reason);
}

function verifySuite(readSource, suite) {
  const before = suiteEvidence(readSource('original', suite), suite);
  const after = suiteEvidence(readSource('repair', suite), suite);
  // Compare the full tests and helpers. A previously empty async method can now supply fixture data.
  const stubs = fixtureMethods(before.file).flatMap((method, index) =>
    /^\{\s*return \{\};\s*\}$/.test(method.body.getText(before.file)) ? [index] : []
  );

  const beforeSkips = before.file.text.match(/\.\s*(?:skip|only|todo)\b/g) ?? [];
  const afterSkips = after.file.text.match(/\.\s*(?:skip|only|todo)\b/g) ?? [];
  requireThat(afterSkips.length <= beforeSkips.length, 'New skip or test filter in ' + suite);
  preserveStatements(before.file, after.file, stubs);
  return { before, after };
}

function requireExecution(original, repair, suite, test) {
  requireThat(original.command.split(' ').includes(suite), 'Missing test suite ' + suite);
  requireThat(
    original.failed.get(test) === 1 && !original.passed.has(test) && repair.passed.get(test) === 1,
    'Missing, skipped or ambiguous execution of ' + test
  );
  requireThat(!repair.skipped.has(test), 'Skipped execution of ' + test);
  original.failed.delete(test);
}

export function compareCoverage(originalLog, repairLog, readSource, { shard, factoryShard }) {
  const original = shardLog(originalLog);
  const repair = shardLog(repairLog);
  requireThat(
    original.shard === factoryShard && repair.shard === factoryShard && original.command === repair.command,
    'Factory shard or test command changed.'
  );
  requireThat(!repair.failed.size, 'Repair shard still has failures.');
  const mapping = failures(original.summary);
  requireThat(mapping.length, 'Missing original failure records.');
  requireThat(mapping.length === original.failed.size, 'Missing or ambiguous original failure records.');
  for (const [name, count] of original.passed)
    requireThat(repair.passed.get(name) >= count, 'Lost passing coverage for ' + name);
  return matchFailures(original, repair, mapping, readSource, shard);
}

function matchFailures(original, repair, mapping, readSource, shard) {
  const suites = new Map();
  for (const { suite, line, test } of mapping) {
    requireExecution(original, repair, suite, test);
    if (!suites.has(suite)) suites.set(suite, verifySuite(readSource, suite));
    const { before, after } = suites.get(suite);
    requireThat(
      before.tests.get(test) === line && after.tests.get(test),
      'Missing or ambiguous test declaration for ' + suite + ' ' + test
    );
  }
  return mapping.map(({ suite, test, line }) => ({
    suite,
    test,
    shard,
    originalLine: line,
    passingLine: suites.get(suite).after.tests.get(test),
  }));
}
