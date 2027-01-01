import { repairIdentity } from '../verify-test-results.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { flowBrowserOrderModifier } from '../browser-scenario-policy.mjs';
import { maximumFocusedArguments, normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { git, requireThat } from './common.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';

const browserScript = 'scripts/flow-browser.mjs';
const nodeFailure = /^[ \t]*test at ([\w./-]+):\d+:\d+\r?\n[ \t]*✖ ((.+?)(?: \([\d.]+ms\))?)\r?$/gm;
const vitestFailure = /^[ \t]*FAIL[ \t]+([\w./-]+) > (.+)\r?$/gm;
const regexLiteral = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function savedOutput(root, log) {
  if (!log) return '';
  try {
    return stripVTControlCharacters(readFileSync(retainedEvidencePath(root, log.path, log.sha256), 'utf8'));
  } catch {
    return '';
  }
}

function browserCases(command, output, policy, records) {
  const [part] = command.filter(policy.isCiPart);
  const started = [...output.matchAll(/^START (.+)\r?$/gm)].map(([, title]) => title.trimEnd());
  const cases = Array.from(output.matchAll(/^FAIL (.+)\r?$/gm), ([, title]) => {
    const name = title.trimEnd();
    const flag = policy.scenarioFlag(name);
    requireThat(flag, `The failed browser scenario "${name}" has no selector on the repaired commit.`);
    const saved = records.find((record) => record.name === name && browserPartMatches(record.command, part, policy));
    if (saved) {
      const modifiers = command.filter((arg) => arg === flowBrowserOrderModifier);
      return {
        ...saved,
        command: [...new Set([...saved.command, ...modifiers])],
        expectedCases: browserNames(saved.command, policy),
      };
    }
    const flags = command.slice(2).filter((value) => value === flowBrowserOrderModifier || policy.isSelector(value));
    const predecessors = started.slice(0, started.lastIndexOf(name)).map((scenario) => {
      const selector = policy.scenarioFlag(scenario);
      requireThat(selector, `The preceding browser scenario "${scenario}" has no replay selector.`);
      return selector;
    });
    const selected = [...new Set([...flags, ...predecessors, flag])];
    return {
      name,
      command: ['node', browserScript, ...[part].filter(Boolean), ...selected],
      expectedCases: browserNames(selected, policy),
    };
  });
  return cases.filter(({ command }) => command.length <= maximumFocusedArguments);
}

function browserPartMatches(command, part, policy) {
  if (command[1] !== browserScript) return false;
  const savedPart = command.find(policy.isCiPart);
  return !savedPart || !part || savedPart === part;
}

function browserNames(command, policy) {
  return [...new Set(command.filter(policy.isSelector).map(policy.scenarioName))];
}

function failedSubtestParents(output) {
  const parents = new Map();
  let parent;
  const lines = /^(?:▶ (.+)|[✔✖] .+|[ \t]+✖ (.+))$/gm;
  for (const [, title, failure] of output.matchAll(lines)) {
    if (!failure) parent = title;
    else if (parent) parents.set(failure, parent);
  }
  return parents;
}

function nodeCases(_command, output, _policy, records) {
  const parents = failedSubtestParents(output);
  return Array.from(output.matchAll(nodeFailure), ([, file, result, name]) => {
    const saved = records.find((record) => record.expectedTests?.includes(name) && record.command?.includes(file));
    if (saved) return { ...saved, expectedCases: saved.expectedTests };
    return {
      name,
      expectedCases: [name],
      command: ['node', '--test', `--test-name-pattern=^${regexLiteral(parents.get(result) ?? name)}$`, file],
    };
  });
}

function vitestCases(_command, output) {
  return Array.from(output.matchAll(vitestFailure), ([, file, title]) => ({
    name: `${file} > ${title.trimEnd()}`,
    command: [
      'pnpm',
      'exec',
      'vp',
      'test',
      'run',
      file,
      '--reporter=verbose',
      `--testNamePattern=(?:^|.* > )${regexLiteral(title.trimEnd())}$`,
    ],
  }));
}

const caseReaders = new Map([
  [browserScript, browserCases],
  ['--test', nodeCases],
  ['test:factory', nodeCases],
  ['factory', nodeCases],
  ['tests', vitestCases],
]);

function discoveredCases(root, check, policy, records) {
  const { command, log, name } = check;
  const read = caseReaders.get(command[1]) ?? caseReaders.get(command[2]) ?? caseReaders.get(name);
  return read ? read(command, savedOutput(root, log), policy, records) : [];
}

function savedRecords(checkout) {
  const directory = join(checkout, '.github/pr-repair-tests');
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .sort()
    .filter((file) => file.endsWith('.json'))
    .flatMap((file) => {
      try {
        const record = JSON.parse(readFileSync(join(directory, file), 'utf8'));
        return Array.isArray(record?.command) ? [record] : [];
      } catch {
        return [];
      }
    });
}

export function failedTestReplays(root, checks, policy, checkout = root) {
  const records = checks.length ? savedRecords(checkout) : [];
  const replays = checks
    .filter((check) => Array.isArray(check.command))
    .flatMap((check) => {
      try {
        return selectCases(root, replayInput(check), policy, records);
      } catch {
        return [];
      }
    });
  const named = replays.filter((replay) => replay.expectedCase);
  const covered = new Set(
    named.flatMap((replay) => replay.expectedCases.map((name) => JSON.stringify([replay.command.at(-1), name])))
  );
  const jobs = checks
    .filter((check) => check.name === 'github-job')
    .flatMap((check) => githubJobCases(root, checkout, check, policy))
    .filter((replay) => !covered.has(JSON.stringify([replay.command.at(-1), replay.name])));
  return [...named, ...jobs, ...replays.filter((replay) => !replay.expectedCase)];
}

function replayInput(check) {
  const [tool, ...args] = check.command;
  const command = [/\/node$/.test(tool) ? 'node' : tool, ...args];
  return { ...check, originalCommand: check.originalCommand ?? check.command, command };
}

function githubJobCases(root, checkout, check, policy) {
  const output = savedOutput(root, check.log).replace(/^.*?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, '');
  const cases = nodeCases([], output, policy, []);
  if (!cases.length) return [];
  const files = new Set(git(checkout, 'ls-files', 'scripts/*.check.mjs').split('\n'));
  return cases
    .filter(({ command }) => files.has(command.at(-1)))
    .flatMap((selected) => validatedCase(check, selected, policy));
}

function hasSelectedCases(check) {
  return check.expectedCase || check.expectedCases?.length;
}

function selectCases(root, check, policy, records) {
  if (hasSelectedCases(check)) return validatedCase(check, check, policy);
  const cases = discoveredCases(root, check, policy, records);
  const named = cases.flatMap((selected) => validatedCase(check, selected, policy));
  if (!named.length) return supportedReplay(check, policy);
  return check.command[1] === '--test' ? [...named, ...supportedReplay(check, policy)] : named;
}

function validatedCase(check, selected, policy) {
  try {
    const replay = namedReplay(check, selected, policy);
    return replay.expectedCases.every((name) => typeof name === 'string' && name.trim()) ? [replay] : [];
  } catch {
    return [];
  }
}

function supportedReplay(check, policy) {
  try {
    const [command] = normalizeFocusedTests([check.command], policy);
    return [{ ...check, command, expectedCases: [] }];
  } catch {
    return [];
  }
}

function namedReplay(check, { name, command, expectedCases = [name], timeoutMs, environment, source }, policy) {
  return {
    name,
    command: normalizeFocusedTests([command], policy)[0],
    expectedCase: true,
    expectedCases,
    originalCommand: check.originalCommand,
    originalCwd: check.originalCwd,
    source,
    timeoutMs: timeoutMs ?? check.timeoutMs,
    environment: { ...check.environment, ...environment },
  };
}

export function observedFocusedPasses(output) {
  const passes = new Set();
  const lines = stripVTControlCharacters(output).matchAll(
    /^[ \t]*(?:(?:PASS (?:browser scenario: )?|✔ |✓ )(.+?)(?: \([\d.]+ms\)| [\d.]+ms)?|ok \d+ - (.+))\r?$/gm
  );
  for (const [, name, tapName] of lines) {
    if (name) passes.add(name);
    else if (!/ # (?:SKIP|TODO|EXPECTED FAILURE)(?: |$)/.test(tapName)) {
      passes.add(tapName.replace(/\\([\\#])/g, '$1'));
    }
  }
  return passes;
}

function failedBrowserSelection(check, output, policy) {
  const names = [...output.matchAll(/^FAIL (.+)\r?$/gm)].map(([, title]) => title.trimEnd());
  const failed = [...new Set([...names, ...(check.failedScenarios ?? [])])];
  if (!failed.length) return [];
  const flags = failed.map(policy.scenarioFlag);
  requireThat(flags.every(Boolean), 'A failed browser scenario has no selector on the repaired commit.');
  const modifiers = check.command.filter((arg) => policy.isCiPart(arg) || arg === flowBrowserOrderModifier);
  return [{ name: failed.join(', '), command: ['node', browserScript, ...modifiers, ...flags], expectedCases: failed }];
}

function fallbackSelection(root, check, policy, checkout) {
  if (check.name === 'focused-browser') return [];
  return failedTestReplays(root, [check], policy, checkout);
}

function pushSelection(root, check, policy, checkout) {
  const { command = [] } = check;
  const script = command[1];
  if (![browserScript, '--test', 'run'].includes(script)) return failedTestReplays(root, [check], policy, checkout);
  const output = savedOutput(root, check.log);
  const cases =
    script === browserScript ? failedBrowserSelection(check, output, policy) : nodeCases(command, output, policy, []);
  if (!cases.length) return fallbackSelection(root, check, policy, checkout);
  return cases.map((selected) => ({
    ...namedReplay({ ...check, originalCommand: check.command }, selected, policy),
    ...(script === browserScript && { focusedBrowserRepair: true }),
  }));
}

export function pushTestReplays(root, checks, policy, checkout) {
  const groups = checks.map((check) => pushSelection(root, check, policy, checkout));
  if (groups.some((group, index) => !group.length && checks[index].command)) return [];
  const replays = distinctPushCases(groups, checks);
  const named = replays.filter((row) => row.expectedCase);
  const files = new Set(named.filter(isNamedNode).map(nodeFileIdentity));
  return [...named, ...replays.filter((row) => needsPushReplay(row, files))];
}

function distinctPushCases(groups, checks) {
  const explicit = groups.filter((_, i) => checks[i].name !== 'github-job').flat();
  const caseKey = ({ command, expectedCases }) => JSON.stringify([command, expectedCases]);
  const covered = new Set(explicit.filter(isNamedNode).map(caseKey));
  const inferred = groups.filter((_, i) => checks[i].name === 'github-job').flat();
  for (const row of inferred) {
    const key = caseKey(row);
    if (covered.has(key)) continue;
    covered.add(key);
    explicit.push(row);
  }
  return explicit;
}

function isNamedNode({ command }) {
  return [command.length === 4, command[1] === '--test', command[2]?.startsWith('--test-name-pattern=')].every(Boolean);
}

function nodeFileIdentity({ command, environment, timeoutMs, originalCwd }) {
  const file = [command[0], '--test', command.at(-1)];
  return JSON.stringify([originalCwd, repairIdentity({ command: file, environment, timeoutMs })]);
}

function needsPushReplay(row, files) {
  if (row.expectedCase) return false;
  if (row.command.length !== 3 || row.command[1] !== '--test') return true;
  return !files.has(nodeFileIdentity(row));
}
