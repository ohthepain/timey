import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { flowBrowserOrderModifier } from '../browser-scenario-policy.mjs';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';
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

function browserCases(command, output, policy) {
  const flags = command
    .slice(2)
    .filter((flag) => flag === flowBrowserOrderModifier || policy.isCiPart(flag) || policy.isSelector(flag));
  return Array.from(output.matchAll(/^FAIL (.+)\r?$/gm), ([, title]) => {
    const name = title.trimEnd();
    const flag = policy.scenarioFlag(name);
    requireThat(flag, `The failed browser scenario "${name}" has no selector on the repaired commit.`);
    return { name, command: ['node', browserScript, ...new Set([...flags, flag])] };
  });
}

function nodeCases(_command, output) {
  return Array.from(output.matchAll(nodeFailure), ([, file, name]) => ({
    name,
    command: ['node', '--test', `--test-name-pattern=^${regexLiteral(name)}$`, file],
  }));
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
  ['tests', vitestCases],
]);

function discoveredCases(root, check, policy) {
  const { command, log, name } = check;
  const read = caseReaders.get(command[1]) ?? caseReaders.get(command[2]) ?? caseReaders.get(name);
  return read ? read(command, savedOutput(root, log), policy) : [];
}

export function failedTestReplays(root, checks, policy) {
  return checks
    .filter(({ command }) => Array.isArray(command))
    .flatMap((check) => {
      const cases = check.expectedCase ? [check] : discoveredCases(root, check, policy);
      if (cases.length) {
        return cases.map(({ name, command }) => ({
          name,
          command: normalizeFocusedTests([command], policy)[0],
          expectedCase: true,
        }));
      }
      try {
        return [{ name: check.name, command: normalizeFocusedTests([check.command], policy)[0] }];
      } catch {
        return [];
      }
    });
}

export function failedTestCaseWasObserved(log, name) {
  return stripVTControlCharacters(readFileSync(log, 'utf8'))
    .split(/\r?\n/)
    .some((line) => {
      const passed = line.trim().match(/^(?:PASS |✔ |✓ |ok \d+ - )(.+?)(?: \([\d.]+ms\)| [\d.]+ms)?$/);
      return passed?.[1] === name;
    });
}
