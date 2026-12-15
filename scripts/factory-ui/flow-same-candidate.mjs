import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { digest, requireThat } from './common.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { flowBrowserCommand } from './flow-focused-evidence.mjs';
import { checkIdentity } from './strategy-readiness.mjs';

const parserProgram = `
import { readFileSync } from 'node:fs';
import { observedFocusedPasses } from './scripts/factory-ui/flow-failed-test-replay.mjs';
process.stdout.write(JSON.stringify([...observedFocusedPasses(readFileSync(0, 'utf8'))]));
`;

function candidatePasses(checkout, output) {
  const result = execFileSync(
    process.execPath,
    ['--permission', '--allow-fs-read=' + checkout, '--input-type=module', '--eval', parserProgram],
    { cwd: checkout, env: {}, input: output, encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024 }
  );
  return new Set(JSON.parse(result));
}

function browserStarts(output) {
  return Array.from(stripVTControlCharacters(output).matchAll(/^START (.+)\r?$/gm), ([, name]) => name.trimEnd());
}

export function correctedBrowserParser(checkout, replay) {
  requireThat(flowBrowserCommand(replay.command) && replay.commandExit === 0, 'The original browser command failed.');
  const output = readFileSync(replay.log.path, 'utf8');
  requireThat(digest(output) === replay.log.sha256, 'The failed replay log changed.');
  const order = browserStarts(output);
  const selected = new Set(replay.selectedCases);
  requireThat(
    order.length && isDeepStrictEqual(new Set(order), selected),
    'The original scenario order is unavailable.'
  );
  const parse = (log) => {
    return isDeepStrictEqual(browserStarts(log), order) ? candidatePasses(checkout, log) : new Set();
  };
  const observed = parse(output);
  requireThat(
    order.every((name) => observed.has(name)),
    'The candidate parser still rejects the original replay.'
  );
  return { order, parse };
}

export async function refreshRepairChecks(provider, workspace, identity, error) {
  const { pr, head, branch, target } = identity;
  const actual = await lookupFlowPR(provider, workspace.branch, pr);
  requireThat(
    matchesFailedPR(actual, { head, branch, target }),
    'The failed required checks belong to a different PR, head or target.'
  );
  const current = await provider.ready(actual, workspace.branch, head, { waitForChecks: true });
  requireThat(
    current.head === head && current.target === target && !current.merged,
    'The required checks changed candidate.'
  );
  const previous = requiredFailures(error);
  requireFailedJobsPassed(previous, current.checks);
  return { identity, previous, current: current.checks };
}

function matchesFailedPR(actual, { head, branch, target }) {
  if (!actual) return false;
  return isDeepStrictEqual(
    [actual.state, actual.head.sha, actual.base.ref, actual.base.sha],
    ['open', head, branch, target]
  );
}

function requiredFailures(error) {
  const failed = new Set(error.githubChecks.map(({ name }) => name));
  return error.observedChecks.filter((check) => check.isRequired && failed.has(check.name ?? check.context));
}

function requireFailedJobsPassed(previous, checks) {
  const passing = checks.filter((check) => check.isRequired && (check.conclusion ?? check.state) === 'SUCCESS');
  const passed = new Set(passing.map(checkIdentity));
  requireThat(
    previous.length && previous.every((check) => passed.has(checkIdentity(check))),
    'The failed required checks have not all passed.'
  );
}
