import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { digest } from './factory-ui/common.mjs';
import {
  bossContributionClosureProof,
  bossContributionProof,
  legacyBrowserProofRequirements,
  requestedBrowserVerdicts,
} from './factory-ui/boss-batch-proof.mjs';
import { focusedBrowserCoverage } from './factory-ui/flow-focused-evidence.mjs';
import { deliveryFeatureProof } from './factory-ui/flow-repair-evidence.mjs';

const check = '#490 — Add a browser regression with one available authentication method and one missing method.';
const name = 'Settings follows the draft method through provider polls while the header waits for Save';
const command = ['node', '--test', 'scripts/openai-header.check.mjs'];
const link = { check, command, test: name };
const candidate = {
  commit: '44350eb1f76f9371fad26269b2efea7ab5807d4f',
  tree: '96dc7cf7fd158556355fda9d80cb141e50043168',
};
const delivered = { commit: 'ba98bafaf4ab83ab3b88444887dcb27c51389047', tree: candidate.tree };
const warning = 'scripts/merge-warning-browser.check.mjs';
const sidebar = 'scripts/sidebar-chat-input.check.mjs';

function fixture(t, output = '✔ ' + name + ' (1566.571375ms)') {
  const root = mkdtempSync(join(process.cwd(), '.issues/case-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'focused.log');
  writeFileSync(path, output);
  const log = { path, sha256: digest(output) };
  const replay = { command, candidate, log, exit: 0 };
  const attempt = { focusedTests: [command], browserCoverage: [link] };
  const workProof = { requested: check, attempts: [attempt] };
  const receipt = { candidate, delivered, workProof, focusedReplays: [replay] };
  function verdicts(requested) {
    const requirements = legacyBrowserProofRequirements({ ...workProof, requested });
    return requestedBrowserVerdicts(
      root,
      receipt,
      { head: delivered.commit, tree: delivered.tree, verificationCommit: candidate.commit },
      requirements
    );
  }
  return { root, receipt, replay, attempt, verdicts };
}

test('#490 exact mapped case satisfies delivery and the eligible identical tree', (t) => {
  const { root, receipt, replay, verdicts } = fixture(t);
  assert.deepEqual(deliveryFeatureProof(root, receipt).outstandingBrowser, []);
  assert.equal(verdicts(check)[0].relationship, 'same-tree');
  replay.candidate = delivered;
  assert.deepEqual(deliveryFeatureProof(root, receipt).outstandingBrowser, []);
  assert.equal(verdicts(check)[0].relationship, 'exact-commit');
  const child = { id: 'settings', ...bossContributionProof(receipt) };
  const result = bossContributionClosureProof(root, child, receipt, { head: delivered.commit, tree: delivered.tree });
  assert.equal(result.outstandingProof, null);
});

for (const [reason, output] of Object.entries({
  unrelated: '✔ unrelated (1ms)',
  failed: '✖ ' + name + ' (1ms)',
  skipped: 'ok 1 - ' + name + ' # SKIP unavailable',
  filtered: 'ℹ tests 0',
  todo: 'ok 1 - ' + name + ' # TODO',
  invalid: name,
})) {
  test('#490 rejects ' + reason + ' even with exit zero', (t) => {
    const { root, receipt } = fixture(t, output);
    assert.equal(deliveryFeatureProof(root, receipt).outstandingBrowser[0].status, 'unresolved');
  });
}

test('#490 requires a link, eligible identity and intact evidence', (t) => {
  const { replay, attempt, verdicts } = fixture(t);
  const unresolved = () => assert.equal(verdicts(check)[0].status, 'unresolved');
  attempt.browserCoverage = [];
  unresolved();
  attempt.browserCoverage = [link];
  replay.candidate = { ...candidate, tree: 'other' };
  unresolved();
  replay.candidate = { ...candidate, commit: 'unverified' };
  unresolved();
  replay.candidate = candidate;
  replay.caseResults = [{ name, passed: false }];
  unresolved();
  replay.caseResults = [];
  replay.exit = 1;
  unresolved();
  replay.exit = 0;
  replay.log.sha256 = 'bad';
  unresolved();
  delete replay.log;
  unresolved();
});

test('one retained result needs a link for each distinct behavior', (t) => {
  const { attempt, verdicts } = fixture(t);
  const second = 'Verify browser readiness after delivery.';
  const statuses = () => verdicts(check + ' ' + second).map((x) => x.status);
  assert.deepEqual(statuses(), ['satisfied', 'unresolved']);
  attempt.browserCoverage.push({ ...link, check: second });
  assert.deepEqual(statuses(), ['satisfied', 'satisfied']);
});

test('named checks credit only the executed script and separate historical from delivery evidence', (t) => {
  const { replay, receipt, verdicts } = fixture(t, '✔ shows a warning (2ms)');
  replay.command = ['node', '--test', warning];
  for (const verb of ['and must run', 'then please verify']) {
    const request = 'Daily review must retain both recordings ' + verb + ' ' + warning + ' on the delivered candidate.';
    assert.equal(verdicts(request)[0].status, 'satisfied');
  }
  const both =
    'Daily review retains ' + warning + ' and ' + sidebar + '. Run both retained scripts on the delivered candidate.';
  assert.deepEqual(
    verdicts(both).map((x) => [x.script, x.status]),
    [
      [warning, 'satisfied'],
      [sidebar, 'unresolved'],
    ]
  );
  const request = 'Perform a historical replay of ' + warning + '. Run ' + warning + ' on the delivered candidate.';
  const statuses = () => verdicts(request).map((x) => x.status);
  receipt.comparisonTarget = 'base';
  assert.deepEqual(statuses(), ['unresolved', 'satisfied']);
  replay.candidate = { commit: 'base', tree: 'old' };
  assert.deepEqual(statuses(), ['satisfied', 'unresolved']);
  replay.candidate = { commit: 'wrong', tree: 'old' };
  assert.deepEqual(statuses(), ['unresolved', 'unresolved']);
});

test('a passed child observation still matches only its own child', (t) => {
  const { root, replay, receipt } = fixture(t);
  const child = { id: 'settings', requestedProof: check, requirements: [{ check, source: 'requested-browser' }] };
  replay.childObservations = [{ check, id: child.id, status: 'passed', observation: 'Ready after polling' }];
  const evaluate = () =>
    bossContributionClosureProof(root, child, receipt, { head: candidate.commit, tree: candidate.tree }).requirements[0]
      .status;
  assert.equal(evaluate(), 'satisfied');
  replay.childObservations[0].id = 'other';
  assert.equal(evaluate(), 'unresolved');
});

test('only declared single-file Node commands can link individual cases', () => {
  const filtered = ['node', '--test', '--test-name-pattern=Settings', command[2]];
  const links = [{ ...link, command: filtered }];
  assert.deepEqual(focusedBrowserCoverage(links, [filtered]), links);
  assert.throws(() => focusedBrowserCoverage(links, [command]), /single-file/);
  const multiple = [...command, warning];
  assert.throws(() => focusedBrowserCoverage([{ ...link, command: multiple }], [multiple]), /single-file/);
});

test('a declared command and recordings alone cannot prove a named run', (t) => {
  const { receipt, attempt, replay, verdicts } = fixture(t, '✔ ' + warning + ' (10ms)');
  replay.command = ['node', '--test', warning];
  attempt.focusedTests = [replay.command];
  const request = 'Daily review must retain both recordings and must run ' + warning + '.';
  assert.equal(verdicts(request)[0].status, 'unresolved');
  receipt.focusedReplays = [];
  attempt.walkthroughs = [{ command: replay.command }];
  assert.equal(verdicts(request)[0].status, 'unresolved');
});

for (const [scenario, target] of [
  ['repaired commit', candidate],
  ['same-tree merge', delivered],
]) {
  test('Close credits the repair-only command and exact browser case on the ' + scenario, (t) => {
    const { root, receipt, replay } = fixture(t);
    receipt.focusedReplays = [];
    receipt.delivered = target;
    const proof = deliveryFeatureProof(root, receipt, [{ candidate, replays: [replay] }]);
    assert.equal(proof.current.checks[0].status, 'passed');
    assert.deepEqual(
      proof.outstandingBrowser.map(({ status }) => status),
      []
    );
  });
}

for (const [reason, change] of Object.entries({
  'different tree': { candidate: { ...candidate, tree: 'other' } },
  'unverified commit': { candidate: { ...candidate, commit: 'other' } },
  'altered digest': { sha256: digest('altered') },
  'missing exact name': { output: '✔ ' + name + ' extra (1ms)' },
  'failed case': { output: '✖ ' + name + ' (1ms)' },
})) {
  test('Close rejects repair-only browser evidence for ' + reason, (t) => {
    const { root, receipt, replay } = fixture(t, change.output);
    receipt.focusedReplays = [];
    if (change.candidate) replay.candidate = change.candidate;
    if (change.sha256) replay.log.sha256 = change.sha256;
    const proof = deliveryFeatureProof(root, receipt, [{ candidate, replays: [replay] }]);
    assert.equal(proof.outstandingBrowser[0].status, 'unresolved');
  });
}

test('Boss Close finds the named case in the saved repair timeline', (t) => {
  const { root, receipt, replay } = fixture(t);
  receipt.focusedReplays = [];
  receipt.featureProof = { repairs: [{ candidate, replays: [replay] }] };
  const child = { id: 'settings', ...bossContributionProof(receipt) };
  const proof = bossContributionClosureProof(root, child, receipt, {
    head: candidate.commit,
    tree: candidate.tree,
  });
  const named = proof.requirements.find(({ source }) => source === 'requested-browser');
  assert.equal(named.status, 'satisfied');
  assert.equal(proof.outstandingProof, null);
});
