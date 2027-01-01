import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from './factory-ui/common.mjs';
import { deliveryFeatureProof } from './factory-ui/flow-repair-evidence.mjs';
import { fixtureProject } from './fixer-fixture.mjs';

const issue = { id: '20270101-example', number: 49, title: 'Review a delivery check', block: 'merge' };
const command = ['node', '--test', 'scripts/shared-publish-pause.check.mjs'];
const missing = ['node', '--test', 'scripts/verify-ci-timing.check.mjs'];
const candidate = {
  commit: '8cccf9a28fa73f8efed730c83fa7554712bf2a6d',
  tree: '7163affe20aa11f2f136b58d3d42678e5dccd6ae',
};
const delivered = { ...candidate, commit: '9739958735f18e691f8202b2911866c6e4a2d023' };

function replay(root, exit) {
  const path = join(root, exit ? 'focused-1.log' : 'passed.log');
  writeFileSync(path, exit ? 'Two assertion failures in shared Publish checks' : 'Passed');
  return {
    command,
    candidate: { head: candidate.commit, tree: candidate.tree },
    exit,
    log: { path, sha256: digest(readFileSync(path)) },
  };
}

function proof(root, focusedReplays, focusedTests = [command]) {
  return deliveryFeatureProof(root, {
    candidate,
    delivered,
    focusedReplays,
    workProof: { attempts: [{ focusedTests }] },
  });
}

test('PR #668 distinguishes a failed replay from missing and passing delivered checks', (t) => {
  const { root } = fixtureProject(t, [issue]);
  const pass = replay(root, 0);
  const failure = replay(root, 1);
  const earlier = { ...pass, candidate: { head: 'earlier', tree: 'old' } };
  const failed = proof(root, [earlier, failure]).current;
  assert.equal(failed.checks[0].status, 'failed');
  assert.match(failed.reason, /failed.*shared-publish-pause/i);
  assert.doesNotMatch(failed.reason, /missing|no retained|pending/i);
  const absent = proof(root, [earlier]).current;
  assert.equal(absent.checks[0].status, 'missing');
  assert.match(absent.reason, /missing.*shared-publish-pause/i);
  const mixed = proof(root, [pass, failure], [command, missing]).current;
  assert.deepEqual(
    mixed.checks.map((check) => check.status),
    ['failed', 'missing']
  );
  assert.match(mixed.reason, /failed.*shared-publish-pause.*missing.*verify-ci-timing/i);
  assert.equal(proof(root, [failure, pass]).current.status, 'passed');
});
