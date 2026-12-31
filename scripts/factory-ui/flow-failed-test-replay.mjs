import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { flowBrowserOrderModifier } from '../browser-scenario-policy.mjs';
import { maximumFocusedArguments, normalizeFocusedTests } from '../verify-merge-checks.mjs';
import { requireThat } from './common.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';

const browserScript = 'scripts/flow-browser.mjs';
const nodeFailure = /^[ \t]*test at ([\w./-]+):\d+:\d+\r?\n[ \t]*✖ (.+?)(?: \([\d.]+ms\))?\r?$/gm;
const vitestFailure = /^[ \t]*FAIL[ \t]+([\w./-]+) > (.+)\r?$/gm;
const regexLiteral = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function savedOutput(root, log) {
  if (!log) return '';
  return stripVTControlCharacters(readFileSync(retainedEvidencePath(root, log.path, log.sha256), 'utf8'));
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

function nodeCases(command, output, _policy, records) {
  return Array.from(output.matchAll(nodeFailure), ([, file, name]) => {
    const saved = records.find((record) => record.expectedTests?.includes(name) && record.command?.includes(file));
    if (saved) return { ...saved, expectedCases: saved.expectedTests };
    return {
      name,
      expectedCases: [name],
      command: command.includes('--test')
        ? command
        : ['node', '--test', `--test-name-pattern=^${regexLiteral(name)}$`, file],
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
    .map((file) => JSON.parse(readFileSync(join(directory, file), 'utf8')))
    .filter(({ command }) => Array.isArray(command));
}

export function failedTestReplays(root, checks, policy, checkout = root) {
  const records = checks.length ? savedRecords(checkout) : [];
  return checks
    .filter(({ command }) => Array.isArray(command))
    .flatMap((check) => {
      const originalCommand = check.originalCommand ?? check.command;
      const [tool, ...args] = check.command;
      const command = [/\/node$/.test(tool) ? 'node' : tool, ...args];
      return selectCases(root, { ...check, originalCommand, command }, policy, records);
    });
}

function selectCases(root, check, policy, records) {
  const cases = check.expectedCase || check.expectedCases ? [check] : discoveredCases(root, check, policy, records);
  if (cases.length) return cases.map((selected) => namedReplay(check, selected, policy));
  return supportedReplay(check, policy);
}

function supportedReplay(check, policy) {
  try {
    return [{ ...check, command: normalizeFocusedTests([check.command], policy)[0] }];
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
  if (!names.length) return [];
  const flags = names.map(policy.scenarioFlag);
  requireThat(flags.every(Boolean), 'A failed browser scenario has no selector on the repaired commit.');
  const modifiers = check.command.filter((arg) => policy.isCiPart(arg) || arg === flowBrowserOrderModifier);
  return [{ name: names.join(', '), command: ['node', browserScript, ...modifiers, ...flags], expectedCases: names }];
}

function failedNodeSelection(output) {
  return Array.from(output.matchAll(nodeFailure), ([, file, name]) => ({
    name,
    command: ['node', '--test', '--test-name-pattern=^' + regexLiteral(name) + '$', file],
  }));
}

function pushSelection(root, check, policy, checkout) {
  const { command = [] } = check;
  const script = command[1];
  if (![browserScript, '--test', 'run'].includes(script)) return failedTestReplays(root, [check], policy, checkout);
  const output = savedOutput(root, check.log);
  const cases = script === browserScript ? failedBrowserSelection(check, output, policy) : failedNodeSelection(output);
  if (!cases.length) return failedTestReplays(root, [check], policy, checkout);
  return cases.map((selected) => namedReplay({ ...check, originalCommand: check.command }, selected, policy));
}

export function pushTestReplays(root, checks, policy, checkout) {
  const groups = checks.map((check) => pushSelection(root, check, policy, checkout));
  if (groups.some((group, index) => !group.length && checks[index].command)) return [];
  return groups.flat();
}
