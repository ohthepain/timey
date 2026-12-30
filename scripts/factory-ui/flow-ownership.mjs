import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireThat } from './common.mjs';

export function flowOwnsIssue(service, issueId, displayFlow) {
  if (service.flowOperationIssueId === issueId || service.flowOperationIssueIds?.has(issueId)) return false;
  if (
    service.flows?.active.has(issueId) ||
    service.flows?.flowBuilds?.has(issueId) ||
    service.flows?.closureTasks?.has(issueId) ||
    service.flows?.overnight?.owns(issueId)
  )
    return true;
  if (typeof issueId !== 'string' || !/^[\w-]{1,100}$/.test(issueId)) return false;
  return savedOwnership(displayFlow ?? readOwnershipFlow(service.root, issueId));
}

function readOwnershipFlow(root, issueId) {
  const path = join(root, '.issues/flows', issueId, 'flow.json');
  if (!existsSync(path)) return;
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  requireThat(
    saved.version === 1 && saved.issueId === issueId && Array.isArray(saved.blocks),
    'The saved issue flow needs reconciliation before another operation can own it.'
  );
  return saved;
}

function savedOwnership(saved) {
  if (!saved) return false;
  return [...saved.blocks, ...(saved.retiredBlocks || [])].some((block) =>
    block.attempts.some(
      (attempt) => !attempt.reconciledAt && ['running', 'stopping', 'uncertain'].includes(attempt.status)
    )
  );
}
