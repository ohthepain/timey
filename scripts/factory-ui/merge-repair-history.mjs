import { realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ciSuiteNames } from '../verify-ci-suites.mjs';
import { redactValue } from './activity.mjs';
import { digest } from './common.mjs';
import { failedTestNames } from './factory-local-test-failures.mjs';
import { mergeTimingReport } from './merge-timing-ui.mjs';
import { readShownFile } from './shown-file.mjs';
import { openProjectEvidence } from './stores/runtime.mjs';

const aggregateSuites = new Map([
  ['local-suite', 'Local suite'],
  ['assembled-stack', 'Assembled stack suite'],
  ['deferred-contribution-suite', 'Contribution suite'],
  ['boss-compatibility', 'Boss compatibility suite'],
]);
const plainSuites = new Set([...aggregateSuites.keys(), 'focused-replay']);
const suiteChecks = new Map([
  ['ci-job', (interval) => Boolean(interval.startedAt) && isHostedSuite(interval)],
  ['local-suite-check', isTestCheck],
  ['focused-command', (interval) => !Array.isArray(interval.command) || isTestCheck(interval)],
]);
const localChecks = new Set(['factory', 'tests', 'flow-browser', 'timey-browser']);
const testName = /\b(?:tests?|suite|specs?|browser|vitest|playwright)\b/i;
const failedConclusions = new Set(['FAILURE', 'TIMED_OUT']);

function isTestCheck({ name = '', command }) {
  return localChecks.has(name) || testName.test(name) || (Array.isArray(command) && testName.test(command.join(' ')));
}

function isHostedSuite({ name = '' }) {
  return name !== 'Early checks' && (ciSuiteNames.has(name) || testName.test(name));
}

function isFailedSuite(suite) {
  if (suite.phase === 'ci-job') return failedConclusions.has(suite.conclusion);
  return suite.status === 'failed' && suite.exitCode !== null;
}

function isSuite(interval) {
  const check = suiteChecks.get(interval.phase);
  return check ? check(interval) : plainSuites.has(interval.phase);
}

function checkInsideSuite(check, suite) {
  if (check.phase !== 'local-suite-check') return false;
  if (!['revision', 'tree', 'target'].every((key) => check[key] === suite[key])) return false;
  const start = Date.parse(check.startedAt);
  return start >= Date.parse(suite.startedAt) && start <= Date.parse(suite.finishedAt);
}

function suiteIntervals(intervals) {
  return intervals.filter((interval) => {
    if (!isSuite(interval) || interval.status === 'skipped') return false;
    if (!aggregateSuites.has(interval.phase)) return true;
    return !intervals.some((check) => checkInsideSuite(check, interval));
  });
}

function hostedJobKey({ runId, runAttempt, jobId, name, id }) {
  return runId == null ? id : JSON.stringify([runId, runAttempt, jobId ?? name]);
}

function undisplayedSuite(suite, hostedJobs) {
  return suite.phase !== 'ci-job' || takeHostedJob(suite, hostedJobs);
}

function takeHostedJob(suite, hostedJobs) {
  const key = hostedJobKey(suite);
  if (hostedJobs.has(key)) return false;
  if (suite.finishedAt && suite.conclusion) hostedJobs.add(key);
  return true;
}

function failingRuns(intervals, hostedJobs) {
  const rounds = [[]];
  const suites = new Set(suiteIntervals(intervals));
  const aggregateRounds = [];
  for (const interval of intervals) {
    if (interval.phase === 'repair-request') rounds.push([]);
    else {
      const current = rounds.at(-1);
      if (aggregateSuites.has(interval.phase)) aggregateRounds.push({ suite: interval, round: current });
      appendSuite(suiteRound(aggregateRounds, interval, current), interval, suites, hostedJobs);
    }
  }
  return rounds.filter((entries) => entries.some(isFailedSuite));
}

function suiteRound(aggregateRounds, interval, current) {
  return aggregateRounds.findLast(({ suite }) => checkInsideSuite(interval, suite))?.round ?? current;
}

function appendSuite(round, interval, suites, hostedJobs) {
  if (suites.has(interval) && undisplayedSuite(interval, hostedJobs)) round.push(interval);
}

const evidenceDirectories = ['evidence', 'factory-ui/flow-evidence', 'store-runtime/evidence'];

function readableEvidencePath(root, path) {
  if (!path) return;
  const file = realpathSync(resolve(root, path));
  const child = relative(join(root, '.issues'), file).split(sep).join('/');
  if (evidenceDirectories.some((directory) => child.startsWith(directory + '/'))) return file;
}

function matchingDigest(content, sha256) {
  return !sha256 || digest(content) === sha256;
}

function shownFile(service, path, sha256) {
  try {
    const root = realpathSync(service.root);
    const file = readableEvidencePath(root, path);
    if (!file) return;
    const { content } = readShownFile(root, file);
    if (matchingDigest(content, sha256)) return content;
  } catch {
    return;
  }
}

async function shownRemoteEvidence(service, issueId, path, sha256, manifest) {
  try {
    return shownFile(service, await openProjectEvidence(service, issueId, path, sha256, { manifest }), sha256);
  } catch {
    return;
  }
}

function evidenceReader(service, issueId, artifacts, manifest) {
  const byPath = new Map(artifacts.map((artifact) => [artifact.originalPath, artifact]));
  const contents = new Map();
  function load(path, sha256) {
    const { path: localPath = path, sha256: retained } = byPath.get(path) ?? {};
    const expected = sha256 ?? retained;
    return shownFile(service, localPath, expected) ?? shownRemoteEvidence(service, issueId, path, expected, manifest);
  }
  return {
    read(path, sha256) {
      if (!path) return;
      const key = JSON.stringify([path, sha256]);
      if (!contents.has(key)) contents.set(key, load(path, sha256));
      return contents.get(key);
    },
    async output(path) {
      const artifact = byPath.get(path);
      if (artifact) return { path: artifact.path, artifactId: artifact.id };
      if ((await this.read(path)) !== undefined) return { path };
    },
  };
}

function parseJSON(content) {
  try {
    return JSON.parse(content);
  } catch {
    return;
  }
}

function attemptEvidence(attempt, label) {
  return attempt.evidence?.findLast((file) => file.label === label) ?? {};
}

async function timingForAttempt(service, attempt, reader) {
  if (!/^[\w-]+$/.test(attempt.id)) return;
  const { path, sha256 } = attemptEvidence(attempt, 'Merge timing');
  const saved = await reader.read(path, sha256);
  const live = join(service.root, '.issues', 'factory-ui', 'flow-evidence', attempt.id, 'merge-timing-live.json');
  return mergeTimingReport(saved, attempt.id) ?? mergeTimingReport(shownFile(service, live), attempt.id);
}

async function repairRecords(attempt, reader) {
  const { path, sha256 } = attemptEvidence(attempt, 'Merge repair index');
  const index = parseJSON(await reader.read(path, sha256));
  return index?.attemptId === attempt.id && Array.isArray(index.attempts) ? index.attempts : [];
}

function repairLogs(records) {
  const evidence = records.flatMap(({ failure }) => failure?.evidence ?? []);
  return new Map(evidence.map(({ originalPath, path }) => [originalPath, path]));
}

function archivedRounds(records) {
  return records.map(archivedSuites).filter((suites) => suites.length);
}

function archivedSuites({ failure = {} }) {
  if (failure.resumedFrom) return [];
  return (failure.checks ?? []).filter(isTestCheck).map((check) => ({
    ...check,
    phase: 'local-suite-check',
    status: 'failed',
  }));
}

function suiteName({ phase, name, command }) {
  if (name) return name;
  if (Array.isArray(command)) return command.join(' ');
  return aggregateSuites.get(phase) ?? 'Focused browser replay';
}

function firstLog(evidence = []) {
  return evidence.find(({ path }) => typeof path === 'string' && /\.(?:log|txt)$/i.test(path))?.path;
}

async function localSuiteLog(suite, reader) {
  const path = outputPath(suite.log) ?? firstLog(suite.evidence);
  if (path || suite.phase !== 'local-suite-check') return path;
  return legacySuiteLog(suite, reader);
}

function outputPath(log) {
  return typeof log === 'string' ? log : log?.path;
}

async function legacySuiteLog(suite, reader) {
  const { evidence = [] } = suite;
  const summary = parseJSON(await reader.read(evidence[0]?.path));
  return summary?.checks?.find(({ name, startedAt }) => name === suite.name && startedAt === suite.startedAt)?.log;
}

function hostedSuiteLog(suite, intervals) {
  const evidence = hostedFailureLogs(suite, intervals);
  const specific = evidence.find(({ label }) => label === 'Failed GitHub job output · ' + suite.name);
  return specific?.path ?? singleHostedFailureLog(suite, intervals, evidence);
}

function hostedFailureLogs(suite, intervals) {
  const related = intervals.find((interval) => sameHostedRun(suite, interval) && hostedFailureMarker(interval));
  return related?.evidence ?? [];
}

function sameHostedRun(first, second) {
  return first.runId === second.runId && first.runAttempt === second.runAttempt;
}

function hostedFailureMarker({ phase }) {
  return phase === 'failure-evidence-available' || phase === 'hosted-failure-evidence';
}

function singleHostedFailureLog(suite, intervals, evidence) {
  const failed = intervals.filter((interval) => sameHostedRun(suite, interval) && isHostedFailure(interval));
  if (failed.length === 1) return evidence.find(({ label }) => label === 'Failed GitHub job output')?.path;
}

function isHostedFailure(interval) {
  return interval.phase === 'ci-job' && isHostedSuite(interval) && isFailedSuite(interval);
}

function hostedOutput(suite) {
  if (
    isHostedSuite(suite) &&
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/job\/\d+)?(?:[?#].*)?$/.test(suite.jobUrl)
  )
    return { url: suite.jobUrl };
}

async function displaySuite(suite, intervals, reader, retainedLogs) {
  const path = suite.phase === 'ci-job' ? hostedSuiteLog(suite, intervals) : await localSuiteLog(suite, reader);
  const savedPath = retainedLogs.get(path) ?? path;
  const output = (await reader.output(savedPath)) ?? hostedOutput(suite);
  const failedTests = await testsForSuite(suite, savedPath, reader);
  return { name: redactValue(suiteName(suite)), startedAt: suite.startedAt, failedTests, output };
}

async function testsForSuite(suite, path, reader) {
  if (!isFailedSuite(suite)) return [];
  if (Array.isArray(suite.failedTests))
    return redactValue(suite.failedTests.filter((name) => typeof name === 'string'));
  const output = stripVTControlCharacters((await reader.read(path)) ?? '')
    .replace(/^.*?\d{2}:\d{2}:\d{2}\.\d+Z\s+/gm, '')
    .replace(/^[\t ]+(?=✖ |not ok )/gm, '')
    .replace(/^[\t ]*FAIL[\t ]+(?=[\w./-]+ > )/gm, ' FAIL  ');
  return redactValue([...new Set(failedTestNames(output))]);
}

async function attemptHistory({ service, attempt, number, reader, hostedJobs }) {
  const report = await timingForAttempt(service, attempt, reader);
  const intervals = report?.intervals ?? [];
  const records = await repairRecords(attempt, reader);
  const rounds = report ? failingRuns(intervals, hostedJobs) : archivedRounds(records);
  const retainedLogs = repairLogs(records);
  return {
    attemptId: attempt.id,
    number,
    startedAt: attempt.startedAt,
    rounds: await Promise.all(
      rounds.map(async (entries) => ({
        suites: await Promise.all(entries.map((suite) => displaySuite(suite, intervals, reader, retainedLogs))),
      }))
    ),
  };
}

export async function mergeRepairHistory(service, issueId, blocks, artifacts, manifest) {
  const reader = evidenceReader(service, issueId, artifacts, manifest);
  const byBlock = {};
  for (const block of blocks) {
    const hostedJobs = new Set();
    const history = [];
    for (const [index, attempt] of orderedAttempts(block.attempts).entries())
      history.push(await attemptHistory({ service, attempt, number: index + 1, reader, hostedJobs }));
    byBlock[block.id] = history;
  }
  return byBlock;
}

function orderedAttempts(attempts) {
  if (attempts.some(({ startedAt }) => !Number.isFinite(Date.parse(startedAt)))) return attempts;
  return attempts.toSorted((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}
