import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './factory-ui/common.mjs';
import { inspectContribution, preserveContribution } from './factory-ui/group-contribution.mjs';

export function committedChild(flows, id, filename = id + '.txt', contents = id) {
  const root = realpathSync(flows.service.root);
  const checkout = join(root, '.issues/issue-work', id);
  const branch = 'codex/issue-' + id;
  const base = git(root, 'rev-parse', 'HEAD');
  git(root, 'worktree', 'add', '-qb', branch, checkout, base);
  writeFileSync(join(checkout, filename), contents);
  git(checkout, 'add', '-f', '--', filename);
  git(checkout, 'commit', '-qm', 'Implement ' + id);
  const directory = join(checkout, '.issues/evidence');
  mkdirSync(directory, { recursive: true });
  const log = join(directory, 'run.log');
  writeFileSync(log, 'Shared test log');
  writeFileSync(join(directory, 'screen.png'), Buffer.from([137, 80, 78, 71]));
  const issue = { id, title: id };
  const flow = {
    issueId: id,
    revision: 1,
    target: { remote: 'origin', branch: 'dev' },
    workspace: { checkout, branch, base },
    blocks: [{ kind: 'work', attempts: [{ status: 'blocked', log }] }],
  };
  return { issue, flow };
}
export async function seedContribution(flows, ...args) {
  const { issue, flow } = committedChild(flows, ...args);
  const inspection = await inspectContribution(flows, issue, flow);
  return preserveContribution(flows, issue, flow, inspection, 'operation-' + issue.id);
}
