import assert from 'node:assert/strict';
import test from 'node:test';
import { requireReviewTutorial, verifiedWalkthroughs } from './factory-ui/review-walkthrough.mjs';

const command = ['node', '--test', 'scripts/search-browser.check.mjs'];
const work = { attempts: [{ focusedTests: [command] }] };
const files = ['scripts/factory-ui/search.js'];
const issue = { id: 'search', title: 'Search by name' };
const steps = [
  {
    before: '/9j/AA==',
    after: '/9j/BB==',
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    instruction: 'Select Search',
    expected: 'Matching names appear',
  },
];
const recording = { surface: 'Factory', steps };
const proof = {
  status: 'passed',
  checks: [{ command, status: 'passed', replay: { files: [{ label: 'tutorial-search.json' }] } }],
};
const read = (value) => () => ({ bytes: Buffer.from(JSON.stringify(value)) });

test('Daily requires a verified capture for a visible change and accepts a repaired replay', () => {
  for (const item of [null, { ...recording, steps: [] }, { ...recording, issueId: 'other' }]) {
    assert.throws(
      () => requireReviewTutorial(issue, work, files, verifiedWalkthroughs(read(item), proof)),
      /Missing verified Daily tutorial/
    );
  }
  requireReviewTutorial(issue, work, files, verifiedWalkthroughs(read(recording), proof));
  requireReviewTutorial(issue, work, ['scripts/verify-merge-checks.mjs'], []);
  requireReviewTutorial(issue, work, ['scripts/factory-ui/flow-merge.mjs'], []);
});

test('Group tutorials must belong to each interactive child and its verified command', () => {
  const children = [issue, { id: 'sort', title: 'Sort button' }, { id: 'guard', title: 'Store browser logs' }];
  const tutorialRequirements = children.map(({ id }) => ({ id, command: id === 'guard' ? null : command }));
  const group = {
    attempts: [{ focusedTests: [command], tutorialRequirements }],
    children,
    groupAttempts: [{ verdicts: [{ id: issue.id, focusedTests: [command] }] }],
  };
  const screens = children.slice(0, 2).map(({ id }) => ({ ...recording, issueId: id, command }));
  assert.throws(() => requireReviewTutorial(issue, group, files, screens.slice(0, 1)), /Sort button/);
  requireReviewTutorial(issue, group, files, screens);
  assert.throws(() => requireReviewTutorial(issue, group, [], screens.slice(1)), /Search by name/);
  assert.throws(() => requireReviewTutorial(issue, { ...work, children }, files, screens), /tutorialRequirements/);
  requireReviewTutorial(issue, { ...group, children: children.slice(2) }, files, []);
  assert.throws(
    () => requireReviewTutorial(issue, group, files, [{ ...screens[0], command: ['wrong'] }, screens[1]]),
    /Search by name/
  );
});

import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { digest } from './factory-ui/common.mjs';
import {
  prepareClosureReview,
  retainClosureReviews,
  closureReviewDays,
  reviewScreens,
} from './factory-ui/closure-review.mjs';

test('Fixed blocks a missing capture and Daily restores only verified historical evidence', (t) => {
  mkdirSync('.cache', { recursive: true });
  const root = mkdtempSync(resolve('.cache/daily-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const closure = { at: new Date().toISOString(), reason: 'fixed' };
  const current = { ...issue, issueNumber: 17, closure };
  assert.throws(() => prepareClosureReview(root, current, closure, { changedFiles: files }), /Record a tutorial/);
  assert.equal(closure.review_id, undefined);
  prepareClosureReview(root, current, closure, { changedFiles: files, walkthroughs: [recording] });
  retainClosureReviews(root, current);
  const id = closure.review_id;
  const folder = join(root, '.issues/closure-review');
  rmSync(join(folder, id + '.screens'));
  const data = JSON.stringify(recording);
  const file = { path: 'tutorial-search.json', label: 'tutorial-search.json', sha256: digest(data) };
  const path = join(folder, 'merged-delivery.json');
  const check = { status: 'passed', command, replay: { files: [file] } };
  const record = JSON.stringify({
    kind: 'close-delivery',
    closure,
    changedFiles: files,
    attachments: [file],
    featureProof: { current: { status: 'passed', checks: [check] } },
  });
  writeFileSync(path, record);
  current.accepted_result = { evidence: [{ path, sha256: digest(record) }] };
  const entry = () =>
    closureReviewDays(
      root,
      () => current,
      () => false
    ).days[0].entries[0];
  writeFileSync(join(folder, file.path), 'corrupt');
  assert.equal(entry().reviewKind, 'missing');
  writeFileSync(join(folder, file.path), data);
  assert.equal(entry().reviewKind, 'tutorial');
  assert.deepEqual(reviewScreens(root, id), [{ ...recording, command }]);
  assert.equal(entry().reviewedAt, null);
});

test('Daily accepts a justified startup migration even with interface files and browser checks', () => {
  const migration = { id: 'migration', title: 'Automatic migration' };
  const tutorialRequirements = [
    { id: migration.id, command: null, reason: 'Startup migrates settings without input.' },
  ];
  const saved = { attempts: [{ focusedTests: [command], tutorialRequirements }] };
  for (const file of ['scripts/factory-ui/settings.js', 'src/hooks/useSettings.ts'])
    requireReviewTutorial(migration, saved, [file], []);
});
