import ts from 'typescript';
import { git, requireThat } from './common.mjs';

function parse(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const statements = new Map();
  const containers = new Set();
  const calls = [];
  function visit(node) {
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isStatement(node) && !ts.isBlock(node)) record(node);
    ts.forEachChild(node, visit);
  }
  function record(node) {
    const start = node.getStart(file);
    const { line } = file.getLineAndCharacterOfPosition(start);
    const end = file.getLineAndCharacterOfPosition(node.end).line;
    if (end === line && source.slice(file.getPositionOfLineAndCharacter(line, 0), start).trim()) return;
    indexSpan(node, line + 1, end + 1);
  }
  function indexSpan(node, first, last) {
    const enclosing = statements.get(first);
    if (enclosing) containers.add(enclosing);
    for (let line = first; line <= last; line++) statements.set(line, node);
  }
  visit(file);
  return { file, statements, containers, calls };
}

function resolve(target, identifier) {
  if (!target.checker) {
    const options = { allowJs: true, noLib: true, noResolve: true };
    const host = ts.createCompilerHost(options);
    host.getSourceFile = () => target.file;
    target.checker = ts.createProgram([target.file.fileName], options, host).getTypeChecker();
  }
  return target.checker.getSymbolAtLocation(identifier)?.valueDeclaration;
}

function functionName(node) {
  if (node.name) return node.name.getText();
  const parent = node.parent;
  if (ts.isCallExpression(parent)) return callbackIdentity(parent, node);
  return bindingName(parent);
}

function bindingName(parent) {
  return (parent.name ?? parent.left)?.getText();
}

function callbackIdentity(parent, node) {
  const registration = parent.arguments.map((arg) => (arg === node ? null : arg.getText()));
  return [callChain(parent.expression), parent.arguments.indexOf(node), registration];
}

function callChain(node) {
  if (ts.isCallExpression(node)) return [callChain(node.expression), node.arguments.map(receiverArgument)];
  if (ts.isPropertyAccessExpression(node)) return [callChain(node.expression), node.name.text];
  return node.getText();
}

function receiverArgument(arg) {
  return ts.isArrowFunction(arg) || ts.isFunctionExpression(arg) ? null : arg.getText();
}

function frame(parent, child) {
  if (ts.isIfStatement(parent)) return [parent.expression.getText(), parent.thenStatement === child];
  if (ts.isFunctionLike(parent)) return functionName(parent);
  if (ts.isClassLike(parent)) return functionName(parent);
  return controlFrame(parent, child);
}

function shortCircuitFrame(parent, child) {
  if (!ts.isBinaryExpression(parent)) return;
  const operator = parent.operatorToken.getText();
  if (!['&&', '||', '??'].includes(operator)) return;
  return parent.right === child ? [operator, 'right', parent.left.getText()] : [operator, 'left'];
}

function controlFrame(parent, child) {
  if (ts.isIterationStatement(parent, false))
    return parent
      .getText()
      .slice(0, parent.statement.getStart() - parent.getStart())
      .trim();
  if ([ts.SyntaxKind.CaseClause, ts.SyntaxKind.SwitchStatement].includes(parent.kind))
    return parent.expression.getText();
  if (ts.isTryStatement(parent)) return parent.tryBlock === child;
  return shortCircuitFrame(parent, child);
}

const transparent = new Set([
  ts.SyntaxKind.Block,
  ts.SyntaxKind.SourceFile,
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.PropertyAccessExpression,
]);

function context(node, stop) {
  const path = [];
  for (let child = node; child.parent && child.parent !== stop; child = child.parent) {
    const parent = child.parent;
    if (transparent.has(parent.kind)) continue;
    path.push([parent.kind, frame(parent, child)]);
  }
  return path;
}

function onlyCall(target, fn) {
  const calls = target.calls.filter(
    (call) => ts.isIdentifier(call.expression) && resolve(target, call.expression) === fn
  );
  return calls.length === 1 ? calls[0] : undefined;
}

function defaultOff(target, identifier) {
  const binding = resolve(target, identifier);
  if (binding?.kind !== ts.SyntaxKind.BindingElement || binding.propertyName) return false;
  const param = binding.parent.parent;
  return forwardedParameter(target, identifier, param);
}

function forwardedParameter(target, identifier, param) {
  if (!ts.isParameter(param)) return false;
  const fn = param.parent;
  const call = onlyCall(target, fn);
  const arg = call?.arguments[fn.parameters.indexOf(param)];
  return arg?.kind === ts.SyntaxKind.ObjectLiteralExpression ? forwardsDefault(target, arg, identifier) : false;
}

function forwardsDefault(target, arg, identifier) {
  const property = arg.properties.at(-1);
  if (property?.kind !== ts.SyntaxKind.ShorthandPropertyAssignment || property.name.text !== identifier.text)
    return false;
  return falseParameter(target.checker.getShorthandAssignmentValueSymbol(property));
}

function falseParameter(symbol) {
  const source = symbol?.valueDeclaration;
  return source?.kind === ts.SyntaxKind.Parameter && isFalse(source.initializer);
}

function isFalse(node) {
  return node?.kind === ts.SyntaxKind.FalseKeyword;
}

function extractedFunction(statement) {
  if (!ts.isIfStatement(statement)) return;
  if (!firstInBlock(statement)) return;
  const outer = statement.parent.parent;
  if (!ts.isIfStatement(outer)) return;
  return enclosingHelper(outer);
}

function firstInBlock(node) {
  return ts.isBlock(node.parent) && node.parent.statements[0] === node;
}

function enclosingHelper(outer) {
  const fn = outer.parent.parent;
  if (!ts.isFunctionDeclaration(fn) || !firstInBlock(outer)) return;
  return { fn, outer };
}

function assignmentSite(call) {
  if (!call) return;
  const parent = call.parent;
  if (parent.right !== call) return;
  if (plainAssignment(parent)) return parent.parent;
}

function plainAssignment(parent) {
  return parent.operatorToken?.kind === ts.SyntaxKind.EqualsToken && ts.isExpressionStatement(parent.parent);
}

function extracted(target, original, statement) {
  const helper = extractedFunction(statement);
  if (!helper) return false;
  const { fn, outer } = helper;
  const call = onlyCall(target, fn);
  const site = assignmentSite(call);
  if (!site) return false;
  if (!forwardsInputs(target, fn, call, outer, statement)) return false;
  return JSON.stringify([...context(statement, fn), ...context(site)]) === original;
}

function forwardsInputs(target, fn, call, outer, statement) {
  const condition = outer.expression;
  const test = statement.expression;
  if (!ts.isPrefixUnaryExpression(condition) || !ts.isCallExpression(test)) return false;
  return sameArguments(target, fn, call, [condition.operand, ...test.arguments]);
}

function sameArguments(target, fn, call, inputs) {
  for (const input of inputs) {
    const index = fn.parameters.indexOf(resolve(target, input));
    if (index < 0 || call.arguments[index]?.getText() !== input.getText()) return false;
  }
  return true;
}

function extendedReturn(before, after) {
  if (!ts.isReturnStatement(before) || !ts.isReturnStatement(after)) return false;
  return extendedObject(before.expression, after.expression);
}

function extendedObject(before, after) {
  const fields = before?.properties;
  const additions = after?.properties;
  if (![fields, additions].every(Boolean)) return false;
  return preservesFields(
    fields.map((p) => p.getText()),
    additions
  );
}

function preservesFields(fields, additions) {
  let index = 0;
  for (const property of additions) {
    if (property.getText() === fields[index]) index++;
    else if (!ts.isShorthandPropertyAssignment(property)) return false;
  }
  return index === fields.length;
}

function matches(target, original, statement) {
  if (!statement) return false;
  const path = JSON.stringify(context(original));
  const samePath = JSON.stringify(context(statement)) === path;
  if (statement.getText() === original.getText()) return sameLocation(samePath, target, path, statement);
  if (!samePath) return false;
  return equivalent(target, original, statement);
}

function sameLocation(samePath, target, path, statement) {
  return samePath || extracted(target, path, statement);
}

function equivalent(target, original, statement) {
  if (!ts.isIfStatement(statement)) return extendedReturn(original, statement);
  return guarded(target, original, statement);
}

function guarded(target, original, statement) {
  const guard = statement.expression;
  return (
    !statement.elseStatement &&
    statement.thenStatement.getText() === original.getText() &&
    negatedIdentifier(guard) &&
    defaultOff(target, guard.operand)
  );
}

function negatedIdentifier(guard) {
  return (
    ts.isPrefixUnaryExpression(guard) &&
    guard.operator === ts.SyntaxKind.ExclamationToken &&
    ts.isIdentifier(guard.operand)
  );
}

function retainedStatements(path, before, after, lines, unchangedLines) {
  const original = parse(path, before);
  const target = parse(path, after);
  if (original.file.parseDiagnostics.length || target.file.parseDiagnostics.length) return false;
  return retainedInPlace(original, target, unchangedLines) && retainedMoves(original, target, lines);
}

function retainedInPlace(original, target, unchangedLines) {
  for (const [from, to] of unchangedLines) {
    const statement = original.statements.get(from);
    if (!statement) continue;
    const candidate = target.statements.get(to);
    if (!retainedStatement(original, target, statement, candidate)) return false;
  }
  return true;
}

function retainedStatement(original, target, statement, candidate) {
  if (!original.containers.has(statement)) return matches(target, statement, candidate);
  return (
    candidate?.kind === statement.kind && JSON.stringify(context(statement)) === JSON.stringify(context(candidate))
  );
}

function retainedMoves(original, target, lines) {
  const candidates = [...new Set(target.statements.values())];
  for (const line of lines) {
    const statement = original.statements.get(line);
    if (!statement || candidates.filter((s) => matches(target, statement, s)).length !== 1) return false;
  }
  return true;
}

export function preserveChanges(root, merge, target, paths) {
  if (merge === target) return;
  const delivered = patchLines(root, merge + '^1', merge, paths);
  const subsequent = patchLines(root, merge, target, paths);
  for (const [path, changes] of delivered) {
    const later = subsequent.get(path);
    if (!later) continue;
    const message = 'Delivery ' + merge + ' may have been reverted in ' + path;
    requireThat(![...later.added.values()].some((text) => changes.deleted.has(text)), message);
    checkFile(root, merge, target, path, mapLines(changes, later), message);
  }
}

function checkFile(root, merge, target, path, { removed, unchanged }, message) {
  if (!removed.size && !unchanged.size) return;
  if (!/\.[cm]?[jt]sx?$/.test(path)) {
    requireThat(!removed.size, message);
    return;
  }
  const before = numberedSource(root, merge, path);
  const after = numberedSource(root, target, path);
  requireThat(retainedStatements(path, before, after, removed, unchanged), message);
}

function numberedSource(root, revision, path) {
  return git(root, 'grep', '-h', '-n', '^', revision, '--', path).replace(/^\d+:/gm, '');
}

function mapLines(changes, later) {
  const removed = new Set();
  const unchanged = new Map();
  for (const [line, text] of changes.added) {
    if (!/\w/.test(text)) continue;
    if (later.removed.has(line)) removed.add(line);
    else unchanged.set(line, targetLine(later.offsets, line));
  }
  return { removed, unchanged };
}

function targetLine(offsets, line) {
  return line + (offsets.findLast(([start]) => start <= line)?.[1] ?? 0);
}

function patchLines(root, base, head, paths) {
  const files = new Map();
  const diff = git(root, 'diff', '--no-renames', '-U0', base, head, '--', ...paths);
  for (const section of diff.split(/^diff --git /m).slice(1)) {
    const [header, ...rows] = section.split('\n');
    files.set(header.split(' b/').at(-1), fileLines(rows));
  }
  return files;
}

function fileLines(rows) {
  const file = { added: new Map(), removed: new Set(), deleted: new Set(), offsets: [] };
  let positions;
  for (const row of rows) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (hunk) {
      positions = hunkPositions(hunk, file);
    } else if (positions) {
      recordLine(file, row, positions);
    }
  }
  return file;
}

function recordLine(file, row, positions) {
  if (row.startsWith('+')) file.added.set(positions.to++, row.slice(1));
  if (row.startsWith('-')) recordRemoval(file, positions.from++, row.slice(1));
}

function recordRemoval(file, line, text) {
  file.removed.add(line);
  if (/\w/.test(text)) file.deleted.add(text);
}

function hunkPositions(hunk, file) {
  const from = Number(hunk[1]) + Number(hunk[2] === '0');
  const to = Number(hunk[3]) + Number(hunk[4] === '0');
  const end = from + Number(hunk[2] ?? 1);
  file.offsets.push([end, to + Number(hunk[4] ?? 1) - end]);
  return { from, to };
}
