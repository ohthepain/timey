import { stripVTControlCharacters } from 'node:util';

const prefix = 'node-path:';

export function nodeCase(path, name) {
  if (path?.length === 1) return name;
  return prefix + JSON.stringify(path ?? [null, name]);
}

export function hasNodePaths(command, names) {
  return command[1] === '--test' && names.some((name) => name.startsWith(prefix + '['));
}

function specResults(output) {
  const parents = [];
  const results = [];

  const lines = stripVTControlCharacters(output).replace(/^[ \t]*test at [^\n]+\n[ \t]*✖ .+$/gm, '');
  for (const [, indent, symbol, title] of lines.matchAll(/^([ \t]*)([▶✔✖﹣-]) (.+)$/gm)) {
    const depth = indent.length / 2;
    parents.splice(depth);
    const valid = parents.length === depth;
    if (symbol === '▶') {
      if (valid) parents.push(title);
      continue;
    }
    results.push(specResult(symbol, title, parents, depth));
  }
  const groups = Map.groupBy(results, (row) => row.key);
  return results.map((row) => (groups.get(row.key).length === 1 ? row : { ...row, path: null }));
}

function specResult(symbol, title, parents, depth) {
  const name = title.replace(/ \([\d.]+ms\)(?: # .*?)?$/, '');
  const path = parents.length === depth ? [...parents, name] : null;
  const key = JSON.stringify(path);

  const passed = symbol === '✔' && !/ \([\d.]+ms\) # /.test(title);
  return { symbol, name, path, key, passed, depth };
}

function passingNodePaths(output) {
  const results = specResults(output);
  const byName = Map.groupBy(results, (row) => row.name);
  return new Set(
    results
      .filter((row) => row.passed && row.path)
      .filter((row) => row.path.length > 1 || byName.get(row.name).length === 1)
      .map((row) => (row.path.length === 1 ? nodeCase(null, row.name) : prefix + row.key))
  );
}

export function verifyNodePaths(output, names, observed) {
  const passed = passingNodePaths(output);
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    if (passed.has(name)) observed.add(name);
    else observed.delete(name);
  }
}

function matchPaths(rows, entries) {
  if (rows.length !== entries.length) return [];
  if (entries.some(([, file]) => file !== entries[0][1])) return [];
  return rows.map((row) => row.path);
}

export function nodeFailurePaths(output, failures) {
  const groups = Map.groupBy(
    specResults(output).filter((row) => row.symbol === '✖'),
    (row) => row.name
  );
  const summaries = Map.groupBy(failures, ([, , , name]) => name);
  const paths = new Map();
  for (const [name, entries] of summaries) {
    const rows = groups.get(name) ?? [{ path: [name] }];
    const matched = matchPaths(rows, entries);
    const unresolvedNested = rows.some((row) => row.depth > 0) ? [null, null, name] : undefined;
    entries.forEach((entry, index) => paths.set(entry, matched[index] ?? unresolvedNested));
  }
  return failures.map((entry) => paths.get(entry));
}
