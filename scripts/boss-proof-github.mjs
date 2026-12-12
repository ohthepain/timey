import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { bossBatchTarget } from './factory-ui/boss-batches.mjs';

export const githubJson = (...args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', timeout: 30_000 }));

export function disposableRepository(repository) {
  assert.ok(
    /^[\w.-]+\/[\w.-]+$/.test(repository) && repository?.toLowerCase() !== 'ohthepain/timey',
    'Use a separate disposable GitHub repository.'
  );
}

export function protection(repository, branch, expected, read = githubJson) {
  const rules = read(
    'api',
    `repos/${repository}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
    '--paginate',
    '--slurp'
  );
  const required = rules
    .flat()
    .filter(
      ({ type, parameters }) => type === 'required_status_checks' && parameters.strict_required_status_checks_policy
    )
    .flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context));
  assert.ok(required.includes(expected), branch + ' must require the up-to-date ' + expected + ' check.');
  return required;
}

export function assertProofTarget(repository, target, batch) {
  disposableRepository(repository);
  assert.equal(target, bossBatchTarget, 'Use the disposable repository’s Boss batch target.');
  assert.match(batch, /^boss\/batch\/[\w./-]+$/);
}

export function checkedPull(repository, branch, number, expected, read = githubJson) {
  assert.match(String(number), /^[1-9]\d*$/);
  const api = 'repos/' + repository;
  const pr = read('api', api + '/pulls/' + number);
  assert.equal(pr.base.repo.full_name.toLowerCase(), repository.toLowerCase());
  assert.equal(pr.base.ref, branch);
  assert.ok(pr.merged_at, 'The fixture PR must have landed.');
  const required = protection(repository, branch, expected, read);
  const checks = read('pr', 'checks', String(number), '--repo', repository, '--required', '--json', 'name,state,link');
  const jobs = required.map((name) => {
    const job = checks.find((check) => check.name === name && check.state === 'SUCCESS');
    assert.ok(job, 'Missing passing required job ' + name);
    const path = new URL(job.link);
    assert.equal(path.origin, 'https://github.com');
    const prefix = '/' + repository.toLowerCase() + '/actions/runs/';
    assert.ok(path.pathname.toLowerCase().startsWith(prefix));
    const [, run, id] = /^(\d+)\/job\/(\d+)$/.exec(path.pathname.slice(prefix.length)) ?? [];
    assert.ok(id, 'Use a required live GitHub Actions job.');
    const saved = read('api', api + '/actions/jobs/' + id);
    assert.equal(saved.head_sha, pr.head.sha);
    assert.equal(String(saved.run_id), run);
    assert.equal(saved.conclusion, 'success');
    return { ...job, run, attempt: saved.run_attempt, id };
  });
  const commit = (revision) => read('api', api + '/git/commits/' + revision);
  const head = commit(pr.head.sha);
  const landed = commit(pr.merge_commit_sha);
  assert.equal(head.tree.sha, landed.tree.sha, 'The landed tree differs from the checked tree.');
  return {
    number: pr.number,
    url: pr.html_url,
    branch,
    head: head.sha,
    tree: head.tree.sha,
    landed: landed.sha,
    landedTree: landed.tree.sha,
    parents: landed.parents.map((p) => p.sha),
    mergedAt: pr.merged_at,
    jobs,
  };
}

export function pendingActionsJob({ repository, target, finalPr, checkpointJob }, head, read = githubJson) {
  assert.match(String(checkpointJob), /^[1-9]\d*$/);
  assert.match(String(finalPr), /^[1-9]\d*$/);
  const api = 'repos/' + repository;
  const pr = read('api', api + '/pulls/' + finalPr);
  assert.equal(pr.base.ref, target);
  assert.equal(pr.state, 'open');
  assert.equal(pr.head.sha, head);
  const job = () => {
    const { id, run_id, run_attempt, head_sha, name, status, conclusion } = read(
      'api',
      api + '/actions/jobs/' + checkpointJob
    );
    assert.equal(String(id), String(checkpointJob));
    assert.equal(head_sha, head);
    return { id, run_id, run_attempt, head_sha, name, status, conclusion };
  };
  const pending = job();
  assert.ok(
    ['queued', 'in_progress', 'waiting'].includes(pending.status),
    'Start the fixture while the required job is pending.'
  );
  assert.ok(protection(repository, target, 'Early checks', read).includes(pending.name));
  return {
    pending,
    async wait() {
      const deadline = Date.now() + 20 * 60_000;
      while (Date.now() < deadline) {
        const current = job();
        assert.equal(current.run_attempt, pending.run_attempt);
        if (current.status === 'completed') {
          assert.equal(current.conclusion, 'success');
          return current;
        }
        await delay(5000);
      }
      throw Error('Timed out waiting for fixture Actions job ' + pending.id);
    },
  };
}
