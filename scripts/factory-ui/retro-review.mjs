import { z } from 'zod';
import { requireThat } from './common.mjs';
import { readQueue } from './data.mjs';
import { isInvestigation } from './investigation-records.mjs';
import { issueHasActiveWork } from './issue-cleanup.mjs';
import { requestData } from './flow-block-data.mjs';

export const retroReviewSchema = z
  .object({
    focus: z.enum(['issues', 'investigations']),
    groups: z.array(z.array(z.string().regex(/^[\w-]+$/)).min(2)).optional(),
  })
  .strict();

export function retroReview(service, workflow, { focus, groups }) {
  const { issues, issueFolders } = readQueue(service.root);
  const folders = new Map(issueFolders.map(({ id, name }) => [id, name]));
  const candidates = issues.flatMap((issue) => reviewCandidate(service, workflow, issue, folders, focus));
  if (!groups) return { focus, candidates };

  const byId = new Map(candidates.map((issue) => [issue.id, issue]));
  requireThat(new Set(groups.flat()).size === groups.flat().length, 'Put each issue in only one overlap group.');
  const shortlist = groups
    .flatMap((ids) => rankedGroup(ids, byId))
    .sort(compareGroups)
    .slice(0, 5);
  return { focus, shortlist };
}

function reviewCandidate(service, workflow, issue, folders, focus) {
  const flow = workflow.read(issue);
  if (isInvestigation(issue, flow) !== (focus === 'investigations')) return [];
  const { id, title, issueNumber, state, created, folderId } = issue;
  const folder = folders.get(folderId);
  return [
    {
      id,
      title,
      issueNumber,
      state,
      created,
      folderId,
      folder,
      eligible: state === 'needs-approval' && idleRetro(service, issue, folder),
      wording: requestData(flow).wording,
    },
  ];
}

function compareRecency(first, second) {
  return Date.parse(second.created) - Date.parse(first.created) || second.id.localeCompare(first.id);
}

function rankedGroup(ids, byId) {
  const issues = ids.map((id) => {
    const issue = byId.get(id);
    requireThat(issue, `Issue ${id} is outside this review's open issues and selected focus.`);
    return issue;
  });
  const selected = issues.filter(({ eligible }) => eligible).sort(compareRecency)[0];
  return selected ? [{ selected, overlaps: ids.filter((id) => id !== selected.id) }] : [];
}

function compareGroups(first, second) {
  return second.overlaps.length - first.overlaps.length || compareRecency(first.selected, second.selected);
}

export function idleRetro(service, { id }, folder) {
  return ['retro items', 'retro'].includes(folder?.toLowerCase()) && !issueHasActiveWork(service, id);
}
