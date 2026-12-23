import { isDeepStrictEqual } from 'node:util';
import { flowBrowserCiParts, flowBrowserOrderModifier, isFlowBrowserSelector } from './browser-scenario-policy.mjs';

const fullFactory = 'test:factory';
export const maximumFocusedArguments = 30;
const aggregateScripts = new Set([fullFactory, 'test:browser', 'test:flow', 'test:flow:browser']);
const localPath = (value) => /^(?![/-])(?!.*(?:^|\/)\.\.(?:\/|$))[\w./-]+$/.test(value);
const nodeTestFile = (value) => localPath(value) && /\.(?:mjs|cjs|js)$/.test(value);
const standaloneBrowserPath = /^scripts\/(?!factory-browser\.mjs$)[\w-]+-browser\.mjs$/;

function checkTrailingArguments(args, accepts, reject, rule, start = 0) {
  const index = args.slice(start).findIndex((arg) => !accepts(arg));
  if (index >= 0) reject(index + start + 2, rule);
}

function checkNodeTests(args, reject) {
  checkTrailingArguments(
    args,
    (arg) =>
      nodeTestFile(arg) ||
      arg.startsWith('--test-name-pattern=') ||
      /^--test-reporter=(?:spec|tap|dot)$/.test(arg) ||
      /^--test-reporter-destination=(?:stdout|stderr)$/.test(arg),
    reject,
    'Use a local JavaScript test file or --test-name-pattern=<pattern>.'
  );
  if (!args.some(nodeTestFile)) reject(args.length + 2, 'Provide at least one local JavaScript test file.');
}

function checkFlowBrowserTests(args, reject, { isSelector, isCiPart }) {
  checkTrailingArguments(
    args,
    (arg) => arg === flowBrowserOrderModifier || isCiPart(arg) || isSelector(arg),
    reject,
    'Use a registered Flow browser scenario or CI-part flag, or --reverse-fixture-scenarios.'
  );
  const parts = args.filter(isCiPart);
  if (parts.length > 1) reject(args.lastIndexOf(parts[1]) + 2, 'Select at most one Flow browser CI part.');
  if (!args.some(isSelector)) reject(args.length + 2, 'Provide at least one Flow browser scenario flag.');
}

function checkPnpmScript([script = '', extra], reject) {
  if (!/^(?:typecheck|test:[\w:-]+)$/.test(script))
    reject(2, 'Use typecheck or a named pnpm test script starting with test:.');
  if (aggregateScripts.has(script)) reject(2, 'Aggregate suites are reserved for full verification.');
  if (extra !== undefined) reject(3, 'Pass only the focused pnpm test script name.');
}

function checkVitestPaths(args, reject) {
  ['vp', 'test', 'run'].forEach((expected, index) => {
    if (args[index] !== expected) reject(index + 2, `Use the literal argument ${JSON.stringify(expected)} here.`);
  });
  const isTestFile = (arg) => localPath(arg) && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg);
  if (!args.slice(3).some(isTestFile)) reject(5, 'Provide at least one local Vitest test or spec file.');
  checkTrailingArguments(
    args,
    (arg) => isTestFile(arg) || arg === '--reporter=verbose' || arg.startsWith('--testNamePattern='),
    reject,
    'Use a local Vitest test file, --testNamePattern=<pattern> or --reporter=verbose.',
    3
  );
}

function checkStandaloneBrowser(script = '', args, reject) {
  if (!standaloneBrowserPath.test(script))
    reject(1, 'Use node --test or a local browser check in scripts/<name>-browser.mjs.');
  if (args.length) reject(2, 'Standalone browser checks take no arguments.');
}

const focusedCommands = new Map([
  [
    'node',
    new Map([
      ['--test', checkNodeTests],
      ['scripts/flow-browser.mjs', checkFlowBrowserTests],
    ]),
  ],
  [
    'pnpm',
    new Map([
      ['run', checkPnpmScript],
      ['exec', checkVitestPaths],
    ]),
  ],
]);

function checkFocusedCommand([command, subcommand, ...args], reject, browserPolicy) {
  const commands = focusedCommands.get(command);
  if (!commands) reject(0, 'Use node or pnpm as the command.');
  const check = commands.get(subcommand);
  if (check) return check(args, reject, browserPolicy);
  if (command === 'pnpm') reject(1, 'Use pnpm run or pnpm exec for a focused test.');
  checkStandaloneBrowser(subcommand, args, reject);
}

function normalizeNodeTestPatterns([command, subcommand, ...args]) {
  const remaining = args.values();
  const normalized = [command, subcommand];
  for (const arg of remaining) {
    if (arg === '--test-name-pattern') {
      const { value: pattern } = remaining.next();
      normalized.push(pattern === undefined ? arg : arg + '=' + pattern);
    } else {
      normalized.push(arg);
    }
  }
  return normalized;
}

function normalizeFocusedCommand(argv) {
  return argv[0] === 'node' && argv[1] === '--test' ? normalizeNodeTestPatterns(argv) : argv;
}

const argumentRules = [
  [(arg) => typeof arg === 'string', 'Use a string argument.'],
  [
    (arg) => arg.length <= 500 || /^(?:--test-name-pattern|--testNamePattern)=/.test(arg),
    'Use at most 500 characters per argument except test-name filters.',
  ],
  [(arg) => arg.length <= 16384, 'Use at most 16384 characters per test-name filter.'],
  [(arg) => !/[\r\n\0]/.test(arg), 'Arguments cannot contain line breaks or NUL characters.'],
];

function checkArgument(arg, index, reject) {
  for (const [accepts, rule] of argumentRules) {
    if (!accepts(arg)) reject(index, rule);
  }
}

function requireFocusedCommand(argv, commandIndex, browserPolicy) {
  const prefix = `Record focused test commands as argument arrays. Command ${commandIndex + 1}`;
  if (!Array.isArray(argv)) throw Error(`${prefix} must be an argument array.`);
  function reject(index, rule) {
    const value = index < argv.length ? ` ${JSON.stringify(argv[index])}` : ' is missing';
    throw Error(`${prefix}, argument ${index + 1}${value}. ${rule}`);
  }
  if (argv.length > maximumFocusedArguments)
    reject(maximumFocusedArguments, `Use at most ${maximumFocusedArguments} arguments per command.`);
  for (const [index, arg] of argv.entries()) checkArgument(arg, index, reject);
  checkFocusedCommand(argv, reject, browserPolicy);
  return argv;
}

const defaultBrowserPolicy = { isSelector: isFlowBrowserSelector, isCiPart: (flag) => flowBrowserCiParts.has(flag) };

export function normalizeFocusedTests(value, browserPolicy = defaultBrowserPolicy) {
  if (!Array.isArray(value) || value.length > 20)
    throw Error('Record up to 20 focused test commands as argument arrays.');
  const unique = new Map();
  for (const [index, argv] of value.entries()) {
    const command = Array.isArray(argv) ? normalizeFocusedCommand(argv) : argv;
    unique.set(JSON.stringify(requireFocusedCommand(command, index, browserPolicy)), command);
  }
  return [...unique.values()];
}

export function normalizeRepairCommand({ version, name, command }, browserPolicy) {
  const checkpoint = version === 2 ? workCheckpoint(command) : undefined;
  if (checkpoint) return checkpoint;
  const [normalized] = normalizeFocusedTests([command], browserPolicy);
  if (isRepairTest(normalized)) return normalized;
  throw Error(
    `Unsupported repair command for ${name}: ${JSON.stringify(command)}. ` +
      'Wrap the check in a named node --test case. Use "command": ["node", "--test", "--test-name-pattern=^Case name$", "scripts/repair.check.mjs"], "expectedTests": ["Case name"].'
  );
}

function isRepairTest([tool, script]) {
  return tool === 'node' && ['--test', 'scripts/flow-browser.mjs'].includes(script);
}

function workCheckpoint(command) {
  const base = command?.[4];
  if (!isFullCommit(base)) return;
  const checkpoint = ['node', 'scripts/verify.mjs', '--work-checks', '--base', base];
  const allowed = [checkpoint, [...checkpoint, '--checkpoint-only']];
  if (allowed.some((invocation) => isDeepStrictEqual(command, invocation))) return command;
}

function isFullCommit(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}
