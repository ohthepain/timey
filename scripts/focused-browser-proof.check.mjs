import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bossClosureProof, bossContributionProof } from './factory-ui/boss-batch-proof.mjs';
import { digest } from './factory-ui/common.mjs';
import { receiptFeatureProof } from './factory-ui/flow-repair-evidence.mjs';

const id = '20261224T040409697-5ece01ee808d69d5';
const head = 'dd1be3311e324b47f426c0e036802776b80584bc';
const tree = '0d98e85000817e0d98b65428aa978dd209cc04e0';
const delivered = { commit: 'aca4fb5fa10ff7e3c7e792e99976da1935114770', tree };
const command = ['node', '--test', 'scripts/flow-decisions-browser.check.mjs'];
const other = ['node', '--test', 'scripts/flow-switch-browser.check.mjs'];
const regression = 'Add a browser regression for the editor button and navigation tab.';
const after = 'Run the browser regression post-delivery.';

function evaluate(t, { requested = regression, replay = {}, stale = false, focused = command, scenario } = {}) {
  const root = mkdtempSync(join(process.cwd(), '.issues/decision-proof-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function retain(name, content) {
    const path = join(root, name);
    writeFileSync(path, content);
    return { path, sha256: digest(content) };
  }
  const workProof = {
    requested,
    attempts: [{ head, tree, file: retain('work.json', '{}'), focusedTests: [focused] }],
  };
  const contribution = { id, ...bossContributionProof({ workProof }) };
  if (stale) contribution.requirements.push({ source: 'requested-browser', check: regression });
  const receipt = retain(
    'receipt.json',
    JSON.stringify({
      candidate: { commit: head, tree },
      delivered,
      workProof,
      browser: scenario && {
        candidate: { commit: head, tree },
        results: retain(
          'results.json',
          JSON.stringify({ candidate: { commit: head, tree }, results: [{ name: scenario, passed: true }] })
        ),
        log: retain('browser.log', 'passed'),
        exit: 0,
      },
      focusedReplays: [
        { command: focused, candidate: { head, tree }, log: retain('test.log', 'pass'), exit: 0, ...replay },
      ],
      bossContributions: [contribution],
    })
  );
  const delivery = receiptFeatureProof(root, receipt, { head, tree });
  const close = bossClosureProof(root, receipt, { head, tree }, [contribution]);
  return { delivery, requirements: close.children[0].requirements };
}

test('the decision browser replay covers the regression once in delivery and Close', (t) => {
  const { delivery, requirements } = evaluate(t, { stale: true });
  assert.equal(delivery.current.status, 'passed');
  assert.deepEqual(delivery.outstandingBrowser, []);
  assert.deepEqual(
    requirements.map((row) => row.status),
    ['satisfied']
  );
  assert.deepEqual(requirements[0].result.command, command);
});

for (const [name, replay] of Object.entries({
  missing: { log: null },
  failed: { exit: 1 },
  different: { candidate: { head, tree: 'other' } },
  unrelated: { command: other },
})) {
  test('focused browser proof remains outstanding for ' + name + ' evidence', (t) => {
    const { delivery, requirements } = evaluate(t, { replay });
    assert.equal(delivery.current.status, 'outstanding');
    assert.equal(requirements[0].status, 'unresolved');
  });
}

for (const check of [
  after,
  'After delivery, confirm the browser shows the editor toggle.',
  'After delivery, demonstrate that the browser opens the navigation tab.',
  'After delivery, run the browser regression.',
  'Run scripts/flow-switch-browser.check.mjs.',
]) {
  test('a separate request remains outstanding: ' + check, (t) => {
    const { delivery, requirements } = evaluate(t, { requested: regression + ' ' + check });
    assert.deepEqual(
      delivery.current.checks.map(({ command, status }) => ({ command, status })),
      [{ command, status: 'passed' }]
    );
    assert.deepEqual(requirements[0].result.command, command);
    assert.deepEqual(
      delivery.outstandingBrowser.map((row) => row.check),
      [check]
    );
    assert.deepEqual(
      requirements.map(({ check, status }) => ({ check, status })),
      [
        { check: command.join(' '), status: 'satisfied' },
        { check, status: 'unresolved' },
      ]
    );
  });
}

const classifierCommand = ['node', '--test', 'scripts/focused-browser-proof.check.mjs'];
const filenameRequest = 'Add regression cases in scripts/focused-browser-proof.check.mjs.';
const fixtureRequest =
  filenameRequest + ' Simulate a request to confirm browser behavior after delivery in the fixture.';
const confirmation = 'Confirm browser behavior after delivery.';
const mixedRequest = fixtureRequest + ' ' + confirmation;

for (const [name, requested, scenario, status] of [
  ['test filename', filenameRequest],
  ['simulated request', fixtureRequest],
  ['missing evidence', mixedRequest, undefined, 'unresolved'],
  ['unrelated evidence', mixedRequest, 'Open the browser.', 'unresolved'],
  ['matching evidence', mixedRequest, confirmation, 'satisfied'],
]) {
  test('delivery and Close distinguish simulated browser requests: ' + name, (t) => {
    const { delivery, requirements } = evaluate(t, { requested, focused: classifierCommand, scenario });
    assert.equal(delivery.current.status, 'passed');
    assert.deepEqual(
      delivery.current.checks.map((row) => row.command),
      [classifierCommand]
    );
    assert.deepEqual(
      delivery.outstandingBrowser.map((row) => row.check),
      status === 'unresolved' ? [confirmation] : []
    );
    assert.deepEqual(requirements[0].result.command, classifierCommand);
    assert.equal(requirements[0].status, 'satisfied');
    assert.deepEqual(
      requirements.slice(1).map(({ check, status }) => ({ check, status })),
      status ? [{ check: confirmation, status }] : []
    );
  });
}
