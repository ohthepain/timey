import assert from 'node:assert/strict';
import { join } from 'node:path';
import { gitFixture, configureFixtureBranch } from './git-fixture.mjs';
import { createIssueFlows } from './factory-ui/flow-service.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
export function fixture(t) {
  const { root, git } = gitFixture(t, 'flow-grouping-');
  mkdirSync(join(root, '.issues'));
  writeFileSync(join(root, 'source.txt'), 'original');
  git('add', '.');
  git('commit', '-qm', 'original');
  git('branch', 'dev');
  configureFixtureBranch(root);
  const service = {
    root,
    lifecycleRuns: {},
    lifecycleTasks: new Map(),
    store: { runs: [], connected: new Set() },
    issueChats: { active: new Map() },
    ownServer() {},
  };
  const newFlows = (options = {}) => {
    const flows = createIssueFlows(service, {
      ...options,
      observer: {
        async observe() {
          return {};
        },
      },
      executor: {
        async run() {
          assert.fail('Grouping started issue work.');
        },
        close() {},
      },
      ...options,
    });
    t.after(() => flows.close());
    return flows;
  };
  return { root, git, newFlows, service };
}
