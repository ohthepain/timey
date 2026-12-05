import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { stringify } from 'yaml';
import { importBrowserIssue, installBrowserHumanInput } from './flow-browser-fixture.mjs';
import { git } from './factory-ui/common.mjs';
import { issueClosurePreview } from './factory-ui/issue-decision.mjs';
import { initializeProjectLifecycle, readProjectSettings } from './factory-ui/project-settings.mjs';
import { ensureProjectStores } from './factory-ui/stores/runtime.mjs';

export const closureReviewFixtures = {
  historical: { id: '20261201-review-historical', title: 'Historical closure fixture' },
  repeat: { id: '20261201-review-repeat', title: 'Keyboard shortcut fixture' },
  earlier: { id: '20261201-review-earlier', title: 'Earlier closure fixture', number: 9001 },
  boss: { id: '20261201-review-boss', title: 'Boss batch closure fixture', closeWithOutstandingProof: true },
};

export const reviewFixtureEvidence = {
  passed: 'Pressing Space paused playback.',
  failed: 'The tempo input did not save its value.',
  judgment: 'Approved the rhythm controls design.',
};

function fixtureCheck(revision, kind, status, result) {
  return {
    id: kind + '-' + status,
    kind,
    status,
    revision,
    result,
    instructions: 'Observe the fixture behavior.',
    blocks: 'dependent-work',
    at: new Date().toISOString(),
  };
}

async function importFixture(project, issue, metadata, location = 'open') {
  const report = stringify({ ...issue, state: 'backlog', request_type: 'feature', ...metadata });
  await importBrowserIssue(
    project,
    issue.id,
    '---\n' + report + '---\n\n## Original request\n\n' + issue.title,
    location,
    issue.number
  );
}

export async function seedClosureReview({ service, project, root }) {
  const { historical, repeat, earlier, boss } = closureReviewFixtures;
  const { lifecycle } = readProjectSettings(project);
  if (!lifecycle.present) initializeProjectLifecycle(service, { digest: lifecycle.digest });
  const preferences = join(project, '.issues/preferences.json');
  if (!existsSync(preferences)) writeFileSync(preferences, '{"commit":true}\n');
  installBrowserHumanInput(project, root);
  await ensureProjectStores(service);
  const at = '2020-12-01T10:00:00.000Z';
  const closure = { reason: 'duplicate', label: 'Duplicate', details: '', at, actor: 'human' };
  await importFixture(project, historical, { state: 'closed', closure, closure_history: [closure] }, 'closed');
  const revision = git(project, 'rev-parse', 'HEAD');
  await importFixture(project, repeat, {
    human_checks: [
      fixtureCheck(revision, 'evidence', 'passed', reviewFixtureEvidence.passed),
      fixtureCheck(revision, 'evidence', 'failed', reviewFixtureEvidence.failed),
      fixtureCheck(revision, 'judgment', 'passed', reviewFixtureEvidence.judgment),
    ],
  });
  await importFixture(project, earlier);
  await importFixture(project, boss);
  const flow = service.flows.read(service.flows.selected(boss.id));
  flow.bossBatch = 'closure-review-fixture-batch';
  flow.destination = { branch: 'dev', pr: 2, url: 'https://github.com/test/fixture/pull/2' };
  flow.bossContributions = [
    { ...earlier, pr: 1, revision, head: revision, requestedProof: 'Verify the earlier contribution after delivery.' },
  ];
  await service.flows.store.save(flow, flow.revision);
}

export async function withEarlierClosureDate(close) {
  const yesterday = Date.now() - 86_400_000;
  mock.timers.enable({ apis: ['Date'], now: yesterday });
  try {
    await close();
  } finally {
    mock.timers.reset();
  }
}

export async function stageEarlierClosure({ service }) {
  const issue = service.flows.selected(closureReviewFixtures.earlier.id);
  const { basis } = issueClosurePreview(service, issue);
  await withEarlierClosureDate(() => service.decideIssue(issue.id, issue.state, 'close', basis, '', 'duplicate'));
}
