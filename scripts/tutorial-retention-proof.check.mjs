import assert from 'node:assert/strict';
import test from 'node:test';
import { requireReviewTutorial } from './factory-ui/review-walkthrough.mjs';
import { legacyBrowserProofRequirements, requestedBrowserVerdicts } from './factory-ui/boss-batch-proof.mjs';

const requested503 =
  '- For #503 with absorbed #502, verify that the assignment lists only #503’s full ID despite the Request tracking both source IDs. Show that Daily review retains scripts/merge-warning-browser.check.mjs and scripts/sidebar-chat-input.check.mjs and both sets of tutorial evidence under #503.';
const focusedTests = [
  ['pnpm', 'run', 'test:work-tutorials'],
  ['node', '--test', 'scripts/review-walkthrough.check.mjs'],
];

function outstanding(requested) {
  const requirements = legacyBrowserProofRequirements({ requested, attempts: [{ focusedTests }] });
  return requestedBrowserVerdicts('.', {}, { head: 'delivered', tree: 'tree' }, requirements).map(
    ({ source, status }) => [source, status]
  );
}

test('#503 Daily review retention creates no browser requirement', () => {
  assert.deepEqual(outstanding(requested503), []);
  assert.deepEqual(
    outstanding(requested503.slice(0, -1) + ', then verify the assignment on the delivered candidate.'),
    []
  );
  assert.deepEqual(outstanding('Daily review must retain scripts/example-browser.check.mjs as tutorial evidence.'), []);
});

for (const verb of [', then test', ', then verify', ' and must run', ' then please verify']) {
  test(`Daily review retention followed by ${verb} requires delivery evidence`, () => {
    const requested = `Daily review must retain both recordings${verb} scripts/merge-warning-browser.check.mjs on the delivered candidate.`;
    assert.deepEqual(outstanding(requested), [['requested-browser', 'unresolved']]);
  });
}

test('an explicit browser run requires evidence from the delivered candidate', () => {
  assert.deepEqual(outstanding('Run scripts/merge-warning-browser.check.mjs on the delivered candidate.'), [
    ['requested-browser', 'unresolved'],
  ]);
});

test('running the retained suite on the delivered candidate still needs evidence', () => {
  assert.deepEqual(outstanding(requested503.slice(0, -1) + ' and run it on the delivered candidate.'), [
    ['requested-browser', 'unresolved'],
  ]);
});

test('a historical replay still needs baseline evidence', () => {
  assert.deepEqual(
    outstanding(requested503 + ' Perform a historical replay of scripts/merge-warning-browser.check.mjs.'),
    [['historical-browser', 'unresolved']]
  );
});

for (const requested of [
  requested503.slice(0, -1) + ' and must run both retained scripts on the delivered candidate.',
  requested503 + ' Run both retained scripts on the delivered candidate.',
  'Run scripts/merge-warning-browser.check.mjs and scripts/sidebar-chat-input.check.mjs on the delivered candidate.',
]) {
  test('both scripts require separate delivery results: ' + requested, () => {
    const requirements = legacyBrowserProofRequirements({ requested });
    assert.deepEqual(
      requirements.map(({ script }) => script),
      ['scripts/merge-warning-browser.check.mjs', 'scripts/sidebar-chat-input.check.mjs']
    );
    assert.deepEqual(outstanding(requested), [
      ['requested-browser', 'unresolved'],
      ['requested-browser', 'unresolved'],
    ]);
  });
}

test('#503 missing recordings block Daily review without adding execution checks', () => {
  const issue = { id: '20261226T110000000-0000000000000503', title: 'Merge warning' };
  const command = ['node', '--test', 'scripts/merge-warning-browser.check.mjs'];
  const work = { attempts: [{ focusedTests: [command], tutorialRequirements: [{ id: issue.id, command }] }] };
  assert.throws(() => requireReviewTutorial(issue, work, [], []), /Missing verified Daily tutorial/);
  assert.deepEqual(legacyBrowserProofRequirements({ ...work, requested: requested503 }), []);
});
