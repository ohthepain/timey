import { readGitHubJson } from './github-request-failure.mjs';
import {
  createReadStream,
  createWriteStream,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { stripVTControlCharacters } from 'node:util';
import { ciSuiteId, ciSuiteNames } from '../verify-ci-suites.mjs';
import { digest, requireThat } from './common.mjs';

export function githubCheckRuns(repository, checks) {
  const prefix = `https://github.com/${repository}/actions/runs/`;
  return checks.flatMap((check) => checkRun(prefix, check));
}

function runAddress({ detailsUrl, targetUrl, url }) {
  return detailsUrl ?? targetUrl ?? url;
}

function checkRun(prefix, check) {
  const url = runAddress(check);
  const ids = runIds(prefix, url);
  return ids ? [{ ...ids, url, name: check.name ?? check.context }] : [];
}

function runIds(prefix, url) {
  if (!url?.startsWith(prefix)) return;
  const match = /^(\d+)(?:\/job\/(\d+))?(?:[/?#]|$)/.exec(url.slice(prefix.length));
  if (match) return { runId: match[1], jobId: match[2] };
}

function localCheck(check, folder) {
  const path = join(folder, basename(String(check.log)));
  const present = lstatSync(path, { throwIfNoEntry: false })?.isFile();
  requireThat(check.passed || present, 'The failed GitHub check log is missing from its artifact.');
  return { ...check, log: present ? path : undefined, artifacts: [] };
}

function retainSummaries(folder) {
  return readdirSync(folder)
    .filter((name) => name.endsWith('-summary.json'))
    .map((name, index) => {
      const summary = JSON.parse(readFileSync(join(folder, name), 'utf8'));
      requireThat(Array.isArray(summary.checks), 'The GitHub verification summary has no checks.');
      const path = join(folder, 'repair-summary-' + index + '.json');
      writeFileSync(
        path,
        JSON.stringify({ ...summary, checks: summary.checks.map((check) => localCheck(check, folder)) })
      );
      return path;
    });
}

function retainedFile(path) {
  return { path, sha256: digest(readFileSync(path)) };
}

function summaryEvidence(path) {
  const { checks } = JSON.parse(readFileSync(path));
  const attachments = checks
    .map(({ log }) => log)
    .filter(Boolean)
    .map(retainedFile);
  return { ...retainedFile(path), attachments };
}

function filesIntact({ summaries, evidence }) {
  try {
    const attachments = summaries.flatMap((file) => [file, ...file.attachments]);
    return [...attachments, ...evidence].every(({ path, sha256 }) => retainedFile(path).sha256 === sha256);
  } catch {
    return false;
  }
}

async function downloadSummaries(provider, id, folder, artifact = 'verification-evidence') {
  try {
    await provider.gh([
      'run',
      'download',
      id,
      '--repo',
      provider.config.repository,
      '--name',
      artifact,
      '--dir',
      folder,
    ]);
    return retainSummaries(folder).filter((path) =>
      JSON.parse(readFileSync(path, 'utf8')).checks.some((check) => !check.passed)
    );
  } catch (error) {
    writeFileSync(join(folder, 'artifact-download-error.txt'), error.message);
    return [];
  }
}

async function* withoutTerminalFormatting(chunks) {
  let remainder = '';
  for await (const chunk of chunks) {
    remainder += chunk;
    const lastNewline = remainder.lastIndexOf('\n');
    if (lastNewline === -1) continue;
    yield stripVTControlCharacters(remainder.slice(0, lastNewline + 1));
    remainder = remainder.slice(lastNewline + 1);
  }
  yield stripVTControlCharacters(remainder);
}

async function retainFailedLog(folder, download, label) {
  const raw = join(folder, 'failed-job.raw');
  const pending = join(folder, 'failed-job.pending');
  const path = join(folder, 'failed-job.log');
  const hash = createHash('sha256');
  let hasOutput = false;
  try {
    await download(raw);
    await pipeline(
      createReadStream(raw, { encoding: 'utf8' }),
      withoutTerminalFormatting,
      async function* (chunks) {
        for await (const chunk of chunks) {
          hasOutput ||= /\S/.test(chunk);
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(pending, { mode: 0o600 })
    );
    requireThat(hasOutput, 'GitHub did not return failed job output.');
    await rename(pending, path);
    return { path, sha256: hash.digest('hex'), label };
  } finally {
    await Promise.all([raw, pending].map((file) => rm(file, { force: true })));
  }
}

async function failedRunEvidence(provider, id, runAttempt, folder, summaries) {
  try {
    requireThat(runAttempt > 0, 'GitHub did not return the failed run attempt.');
    const args = [
      'run',
      'view',
      id,
      '--repo',
      provider.config.repository,
      '--attempt',
      String(runAttempt),
      '--log-failed',
    ];
    return [await retainFailedLog(folder, (path) => provider.gh(args, path), 'Failed GitHub job output')];
  } catch (error) {
    if (!summaries.length) throw error;
    return [];
  }
}

function retainedRunMatches(run, previous) {
  return run.run_attempt && run.run_attempt === previous?.run.attempt && filesIntact(previous);
}

function verifyFailedJob(job, check, run) {
  requireThat(
    [
      String(job.id) === check.jobId,
      String(job.run_id) === check.runId,
      run.run_attempt > 0,
      job.run_attempt === run.run_attempt,
      job.head_sha === run.head_sha,
      job.name === check.name,
      job.status === 'completed',
      ['failure', 'timed_out'].includes(job.conclusion),
    ].every(Boolean),
    'GitHub no longer reports this job as a failure for the current candidate and run attempt.'
  );
}

async function downloadJobLog(provider, endpoint, path) {
  const args = ['api', endpoint + '/logs'];
  try {
    await provider.gh(args, path);
  } catch (error) {
    if (!error.message.includes('the response contains terminal escape sequences; pass --allow-escape-sequences'))
      throw error;
    await provider.gh([...args, '--allow-escape-sequences'], path);
  }
}

async function shardEvidence(provider, run, check, folder) {
  const endpoint = `repos/${provider.config.repository}/actions/jobs/${check.jobId}`;
  verifyFailedJob(await readGitHubJson(provider, ['api', endpoint]), check, run);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const evidence = await retainFailedLog(
    folder,
    (path) => downloadJobLog(provider, endpoint, path),
    'Failed GitHub job output · ' + check.name
  );
  const suite = ciSuiteId(check.name);
  const summaries = suite
    ? await downloadSummaries(provider, check.runId, folder, `verification-suite-${suite}-${run.run_attempt}`)
    : [];
  return { summaries, evidence: [evidence] };
}

async function verificationEvidence(provider, id, run, folder, jobs) {
  if (jobs.length) {
    const records = await Promise.all(
      jobs.map((check) => shardEvidence(provider, run, check, join(folder, check.jobId)))
    );
    return {
      summaries: records.flatMap(({ summaries }) => summaries),
      evidence: records.flatMap(({ evidence }) => evidence),
    };
  }
  const summaries = await downloadSummaries(provider, id, folder);
  const evidence = await failedRunEvidence(provider, id, run.run_attempt, folder, summaries);
  return { summaries, evidence };
}

async function runEvidence(provider, id, head, root, previous, collectedAttemptId, jobs) {
  const run = await readGitHubJson(provider, ['api', `repos/${provider.config.repository}/actions/runs/${id}`]);
  requireThat(run.head_sha === head, 'GitHub failure evidence belongs to a different commit.');
  if (!jobs.length && retainedRunMatches(run, previous)) return previous;
  const folder = join(root, '.issues/evidence', 'github-failure-' + id + '-' + randomUUID());
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const { summaries, evidence } = await verificationEvidence(provider, id, run, folder, jobs);
  return {
    summaries: summaries.map(summaryEvidence),
    evidence,
    run: { head: run.head_sha, runId: id, attempt: run.run_attempt },
    collectedAt: new Date().toISOString(),
    collectedAttemptId,
  };
}

function settledRuns(settled, retained) {
  const results = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  const records = new Map(retained.map((result) => [result.run.runId, result]));
  for (const result of results) records.set(result.run.runId, result);
  retained.splice(0, retained.length, ...records.values());
  const unavailable = settled.find(({ status }) => status === 'rejected');
  if (unavailable) throw unavailable.reason;
  return results;
}

function isFailedSuite({ name, conclusion }) {
  return ciSuiteNames.has(name) && ['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE'].includes(conclusion);
}

function failedCheckRuns(repository, error) {
  const required = githubCheckRuns(repository, error.githubChecks ?? []);
  if (error.earlyVerificationFailure) return required.filter(({ jobId }) => jobId);
  const failedRuns = new Set(required.map(({ runId }) => runId));
  const suites = githubCheckRuns(repository, (error.observedChecks ?? []).filter(isFailedSuite));
  const combined = [...required, ...suites.filter(({ runId }) => failedRuns.has(runId))];
  return [...new Map(combined.map((check) => [check.url, check])).values()];
}

function repairJobRuns(repository, error, checks) {
  if (error.earlyVerificationFailure) return checks;
  const trusted = (error.observedChecks ?? []).filter((check) =>
    [
      isFailedSuite(check),
      check.checkSuite?.app?.slug === 'github-actions',
      check.checkSuite?.workflowRun?.workflow?.name === 'Verify',
    ].every(Boolean)
  );
  return githubCheckRuns(repository, trusted).filter(({ jobId }) => jobId);
}

export async function retainGitHubFailure(provider, error, head, root, retained = [], collectedAttemptId) {
  const checks = failedCheckRuns(provider.config.repository, error);
  if (error.earlyVerificationFailure)
    requireThat(checks.length, 'GitHub has no verified failed job URL for this candidate.');
  const jobs = repairJobRuns(provider.config.repository, error, checks);
  const ids = [...new Set(checks.map(({ runId }) => runId))];
  const settled = await Promise.allSettled(
    ids.map((id) =>
      runEvidence(
        provider,
        id,
        head,
        root,
        retained.find(({ run }) => run.runId === id),
        collectedAttemptId,
        jobs.filter(({ runId }) => runId === id)
      )
    )
  );
  const results = settledRuns(settled, retained);
  const summaries = results.flatMap((result) => result.summaries.map(({ path }) => path));
  error.githubRuns = results.map(({ run }) => ({
    ...run,
    checks: checks.filter((check) => check.runId === run.runId),
  }));
  error.evidence = [...(error.evidence || []), ...results.flatMap((result) => result.evidence)];
  if (summaries.length) {
    error.verificationFailure = { summaries };
  }
}

function matchingCI(checkpoint, identity) {
  return ['repository', 'pr', 'head', 'target'].every((key) => checkpoint?.[key] === identity[key]);
}

function sameJob(first, second) {
  return first.runId === second.runId && (first.jobId ?? first.url) === (second.jobId ?? second.url);
}

function observedJobs(repository, checks, priorJobs, attemptId) {
  return checks.flatMap((check) =>
    githubCheckRuns(repository, [check]).map((job) => {
      const { completedAt = null, firstObservedAttemptId = attemptId } =
        priorJobs.find((entry) => sameJob(entry, job)) ?? {};
      return {
        ...job,
        completedAt: check.completedAt ?? completedAt,
        firstObservedAttemptId,
      };
    })
  );
}

function failureAvailableAt(jobs) {
  const completions = jobs
    .map((job) => job?.completedAt)
    .filter((time) => Number.isFinite(Date.parse(time)))
    .sort();
  return completions.length === jobs.length ? completions.at(-1) : null;
}

function failureTiming(checkpoint, results) {
  return results.map(({ runId, attempt: runAttempt, checks }) => {
    const jobs = checks.map((check) => checkpoint.jobs.find((job) => sameJob(job, check)));
    const {
      collectedAt = null,
      collectedAttemptId,
      evidence,
    } = checkpoint.retained.find(({ run }) => run.runId === runId) ?? {};
    return {
      revision: checkpoint.head,
      target: checkpoint.target,
      runId,
      runAttempt: runAttempt ?? null,
      jobs: checks,
      firstObservedAttemptIds: [...new Set(jobs.map((job) => job?.firstObservedAttemptId).filter(Boolean))],
      availableAt: failureAvailableAt(jobs),
      collectedAt,
      collectedAttemptId,
      evidence,
    };
  });
}

function earlierCheckpoint(identity, current, previous) {
  if (matchingCI(current, identity)) return current;
  return previous.findLast((saved) => matchingCI(saved, identity));
}

export function mergeCICheckpoint(root, repository, { block, attempt }) {
  const attempts = block.attempts ?? [];
  const previous = attempts
    .slice(attempts.findLastIndex(({ status }) => status === 'completed') + 1)
    .filter(({ invalidatedAt }) => !invalidatedAt)
    .map(({ result }) => result?.ciCheckpoint)
    .filter(Boolean);
  let checkpoint;
  return {
    observe(candidate, pr, checks = []) {
      const identity = { repository, pr, ...candidate };
      const { jobs: priorJobs = [], retained = [] } = earlierCheckpoint(identity, checkpoint, previous) ?? {};
      const jobs = observedJobs(repository, checks, priorJobs, attempt.id);
      if (jobs.length) checkpoint = { ...identity, jobs, retained: [...retained] };
    },
    async retain(provider, error, candidate, pr) {
      const identity = { repository, pr, ...candidate };
      if (!matchingCI(checkpoint, identity)) checkpoint = { ...identity, jobs: [], retained: [] };
      await retainGitHubFailure(provider, error, candidate.head, root, checkpoint.retained, attempt.id);
      error.failedRevision = candidate.head;
      error.ciFailure = failureTiming(checkpoint, error.githubRuns);
    },
    saved() {
      return checkpoint;
    },
  };
}
