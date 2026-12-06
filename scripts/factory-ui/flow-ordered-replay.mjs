import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { flowBrowserOrderModifier } from '../browser-scenario-policy.mjs';
import { git, requireThat } from './common.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';

export function orderedWorkReplay(workspace, head, file, comparison) {
  const replay = readReplay(workspace, file);
  requireThat(replay.candidate.head === head, 'The ordered replay must run on the committed Work candidate.');
  if (!comparison) return replay;
  const baseline = readReplay(workspace, comparison, replay.command);
  return baseline.comparisonUnavailable ? { ...replay, ...baseline } : { ...replay, comparison: baseline };
}

function readReplay({ checkout }, results, expectedCommand) {
  const data = JSON.parse(readFileSync(results.path, 'utf8'));
  const candidate = replayIdentity(checkout, data.candidate);
  const policy = candidateBrowserTestPolicy(checkout, candidate.head);
  const unavailable = unavailableComparisonFlags(data.command, expectedCommand, policy);
  if (unavailable.length)
    return {
      comparisonUnavailable: `Comparison revision ${candidate.head} does not register ${unavailable.join(', ')}.`,
    };
  const command = orderedCommand(data.command, policy);
  return { candidate, command, ...replayOutcome(data), results };
}

function replayOutcome(data) {
  const { passed, results: scenarios, failure, firstUnexpectedResponse } = data;
  requireThat(
    typeof passed === 'boolean' && validReplayOutcome(data),
    'The ordered replay must contain the browser runner’s outcome and executed scenarios.'
  );
  return {
    exit: passed ? 0 : 1,
    scenarios: scenarios.map(({ name, passed }) => ({ name, passed })),
    failure: typeof failure === 'string' ? failure.split(/\n\s+at /)[0]?.slice(0, 2000) : undefined,
    firstUnexpectedResponse,
  };
}

function unavailableComparisonFlags(command, expected, policy) {
  if (!expected) return [];
  requireThat(isDeepStrictEqual(command, expected), 'The comparison must use the same ordered replay command.');
  return command
    .slice(2)
    .filter((flag) => flag !== flowBrowserOrderModifier && !policy.isSelector(flag) && !policy.isCiPart(flag));
}

function replayIdentity(checkout, { revision: head, tree, clean } = {}) {
  requireThat(
    /^[a-f0-9]{40,64}$/.test(head) && clean === true && git(checkout, 'rev-parse', head + '^{tree}') === tree,
    'Ordered replay evidence must identify a clean commit and its actual tree.'
  );
  return { head, tree };
}

function orderedCommand(argv, policy) {
  const [command] = normalizeFocusedTests([argv], policy);
  requireThat(
    command[0] === 'node' &&
      command[1] === 'scripts/flow-browser.mjs' &&
      new Set(command.slice(2).filter(policy.isSelector)).size > 1,
    'An ordered browser replay requires multiple registered Flow browser scenarios.'
  );
  return command;
}

function validReplayOutcome({ passed, results, failure }) {
  if (!Array.isArray(results) || !results.every(validScenario)) return false;
  return passed ? successfulScenarios(results) : typeof failure === 'string';
}

function successfulScenarios(results) {
  return results.length > 1 && results.every(({ passed }) => passed);
}

function validScenario(entry) {
  return typeof entry?.name === 'string' && typeof entry.passed === 'boolean';
}

function workReplayHistory(blocks) {
  return blocks
    .filter(({ kind }) => kind === 'work')
    .flatMap(({ attempts }) => attempts)
    .filter((attempt) => !attempt.invalidatedAt && !attempt.cancelledByEdit)
    .flatMap(({ result }) => (result?.orderedBrowserReplay ? [result.orderedBrowserReplay] : []));
}

function retainedDeliveryReplays(blocks) {
  return blocks
    .filter(({ kind }) => kind === 'merge')
    .flatMap(({ attempts }) => attempts)
    .filter((attempt) => !attempt.invalidatedAt && !attempt.cancelledByEdit)
    .flatMap(({ result }) => result?.orderedBrowserReplays ?? []);
}

export function unresolvedWorkReplays(blocks, head, deliveryReplays = retainedDeliveryReplays(blocks)) {
  const open = new Map();
  for (const replay of [...workReplayHistory(blocks), ...deliveryReplays]) {
    const key = JSON.stringify(replay.command);
    if (replay.exit) open.set(key, replay);
    else if (replay.candidate.head === head) open.delete(key);
  }
  return [...open.values()];
}

export function orderedReplayMessage(replay) {
  const response = replay.firstUnexpectedResponse;
  const problem = response
    ? [response.scenario, `HTTP ${response.status} ${response.path}`].filter(Boolean).join('. ')
    : replay.scenarios?.find(({ passed }) => !passed)?.name;
  return [`Ordered browser replay failed on ${replay.candidate.head.slice(0, 12)}.`, problem].filter(Boolean).join(' ');
}
