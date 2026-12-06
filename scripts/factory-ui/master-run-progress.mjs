import { sequentialMaster } from './sequential-master.mjs';
import { stackedMaster } from './stacked-master.mjs';

export function singleRunMaster(issue) {
  return Boolean(issue.issue_group) && !sequentialMaster(issue) && !stackedMaster(issue);
}

export function masterRunCommentary(flow, childId) {
  return [...flow.blocks, ...(flow.retiredBlocks || [])]
    .flatMap(({ attempts }) => attempts)
    .sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''))
    .flatMap(({ chatActivity = [] }) => chatActivity)
    .filter(({ commentary, kind }) => commentary || kind === 'progress' || kind === 'milestone')
    .filter(({ issueIds }) => !childId || issueIds?.includes(childId))
    .map(({ kind, text, label }) => ({ kind, text, label }));
}
