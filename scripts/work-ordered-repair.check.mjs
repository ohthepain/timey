import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { flowBrowserScenarioNames } from './browser-scenario-policy.mjs';
import { mergeFixture } from './flow-executor.check.mjs';
const tutorialRequirements = [{ id: 'fixture-issue', command: null, reason: 'Only the test harness changes.' }];

test('Work repairs the Theme picker ordered replay even when the destination fails', async (t) => {
  const command = ['node', 'scripts/flow-browser.mjs', '--queue-header', '--boss-queue-messages'];
  const names = command.slice(2).map((flag) => flowBrowserScenarioNames[flag]);
  const verified = [];
  const f = mergeFixture(t, {
    async verifyWork(_ctx, workspace) {
      verified.push(f.git('-C', workspace.checkout, 'rev-parse', 'HEAD'));
      return { evidence: [] };
    },
  });
  await f.run('understand');
  const { checkout } = f.flow.workspace;
  const git = (...args) => f.git('-C', checkout, ...args);
  const registry = join(checkout, 'scripts', 'browser-scenario-policy.mjs');
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, readFileSync(new URL('./browser-scenario-policy.mjs', import.meta.url)));
  git('add', 'scripts');
  git('commit', '-qm', 'Register browser checks');
  function record(path, passed) {
    writeFileSync(
      join(checkout, path),
      JSON.stringify({
        command,
        candidate: { revision: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), clean: true },
        results: (passed ? names : names.slice(0, 1)).map((name) => ({ name, passed })),
        passed,
        ...(!passed && { failure: 'Theme picker timed out' }),
      })
    );
  }
  const comparison = '.issues/destination.json';
  const results = '.issues/candidate.json';
  record(comparison, false);
  git('commit', '--allow-empty', '-qm', 'Candidate');
  const failed = git('rev-parse', 'HEAD');
  let originalWork;
  f.connection.turn = async (_thread, _cwd, prompt) => {
    if (!originalWork) {
      originalWork = prompt;
      assert.equal(JSON.parse(prompt).currentRequest.fields.goal, f.flow.request.goal);
      record(results, false);
    } else {
      const feedback = JSON.parse(prompt);
      assert.equal(feedback.originalWork, originalWork);
      assert.deepEqual(feedback.failedReplay.command, command);
      assert.equal(feedback.failedReplay.comparison.exit, 1);
      assert.equal(feedback.failedReplay.failure, 'Theme picker timed out');
      writeFileSync(join(checkout, 'source.txt'), 'Restore first Start admission.');
      git('commit', '-qam', 'Fix first Start');
      record(results, true);
    }
    return (
      '```flow-result\n' +
      JSON.stringify({ tutorialRequirements, focusedTests: [], orderedBrowserReplay: { results, comparison } }) +
      '\n```'
    );
  };
  const work = await f.run('work');
  assert.equal(work.status, undefined);
  assert.deepEqual(verified, [failed, git('rev-parse', 'HEAD')]);
  assert.equal(work.result.orderedBrowserReplay.exit, 0);
  assert.equal(work.result.orderedBrowserReplay.candidate.head, verified[1]);
  const retained = work.evidence.find(
    (file) => file.label === 'Ordered Work browser replay' && JSON.parse(readFileSync(file.path)).passed === false
  );
  assert.equal(JSON.parse(readFileSync(retained.path)).candidate.revision, failed);
  t.diagnostic(
    JSON.stringify({
      verified,
      failure: JSON.parse(readFileSync(retained.path)).failure,
      comparisonExit: work.result.orderedBrowserReplay.comparison.exit,
      repairedExit: work.result.orderedBrowserReplay.exit,
    })
  );
});
