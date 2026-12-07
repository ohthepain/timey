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
