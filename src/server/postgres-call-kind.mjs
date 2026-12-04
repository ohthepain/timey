const reads = new Set(['SELECT', 'SHOW', 'TABLE', 'VALUES', 'EXPLAIN']);
const writes = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'COMMENT',
  'GRANT',
  'REVOKE',
  'REINDEX',
  'REFRESH',
  'VACUUM',
  'ANALYZE',
  'CALL',
  'DO',
  'COPY',
  'CLUSTER',
]);
const controls = new Set([
  'BEGIN',
  'START',
  'COMMIT',
  'END',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'SET',
  'RESET',
  'LOCK',
  'DISCARD',
]);

// Ignore literals, quoted identifiers and comments when identifying statement commands.
const tokenPattern =
  /--[^\r\n]*|\/\*|"(?:[^"]|"")*"|\bE'(?:\\[\s\S]|[^'\\]|'')*'|'(?:[^']|'')*'|(\$(?:[a-z_][a-z_0-9]*)?\$)[\s\S]*?\1|[a-z_][a-z_0-9$]*|[();]/gi;

function commentEnd(sql, from) {
  const markers = /\/\*|\*\//g;
  markers.lastIndex = from;
  let depth = 1;
  for (let match = markers.exec(sql); match; match = markers.exec(sql)) {
    depth += match[0] === '/*' ? 1 : -1;
    if (depth === 0) return markers.lastIndex;
  }
  return sql.length;
}

function* sqlTokens(sql) {
  const tokens = new RegExp(tokenPattern);
  for (let match = tokens.exec(sql); match; match = tokens.exec(sql)) {
    const [token] = match;
    if (token === '/*') tokens.lastIndex = commentEnd(sql, tokens.lastIndex);
    else if (!token.startsWith('--')) yield token.toUpperCase();
  }
}

function* statements(tokens) {
  let statement = [];
  for (const token of tokens) {
    if (token === ';') {
      yield statement;
      statement = [];
    } else {
      statement.push(token);
    }
  }
  yield statement;
}

const depthChanges = new Map([
  ['(', 1],
  [')', -1],
]);

function* topLevelTokens(tokens) {
  let depth = 0;
  for (const token of tokens) {
    const change = depthChanges.get(token);
    if (change) depth += change;
    else if (depth === 0) yield token;
  }
}

function isWrite(command) {
  return writes.has(command) || command === 'SELECT INTO';
}

function withCommand(tokens) {
  const cteWrite = tokens.find((token, index) => tokens[index - 1] === '(' && writes.has(token));
  const top = [...topLevelTokens(tokens)];
  const main = top.find((token) => reads.has(token) || writes.has(token));
  return cteWrite ?? selectCommand(main, top);
}

function selectCommand(command, tokens) {
  return command === 'SELECT' && tokens.includes('INTO') ? 'SELECT INTO' : command;
}

function statementCommand(tokens) {
  const [first] = tokens;
  if (first === 'WITH') return withCommand(tokens);
  return selectCommand(first, [...topLevelTokens(tokens)]);
}

function operation(commands) {
  const write = commands.find(isWrite);
  if (write) return { kind: 'write', operation: write };
  const read = commands.find((command) => reads.has(command));
  if (read) return { kind: 'read', operation: read };
  const control = commands.find((command) => controls.has(command));
  return { kind: 'control', operation: control ?? 'Query' };
}

export function describePostgresCall(query) {
  const sql = typeof query === 'string' ? query : query?.text;
  return operation([...statements(sqlTokens(typeof sql === 'string' ? sql : ''))].map(statementCommand));
}
