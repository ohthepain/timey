import { z } from 'zod';
import { requireThat } from './common.mjs';
import { createProjectDiscussTools } from './project-discuss-tools.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { ensureProjectStores } from './stores/runtime.mjs';

const issueId = z.string().regex(/^[\w-]{1,100}$/);
const selection = z.object({ issueId }).strict();
const startInput = selection.extend({ revision: z.number().int().nonnegative() });
const closeInput = startInput.extend({
  reportBasis: z.string().regex(/^[a-f0-9]{64}$/),
  resolution: z
    .string()
    .regex(/^[\w-]+$/)
    .max(200),
  details: z.string().max(4000).optional(),
});

function remoteTool(description, schema, run, annotations) {
  return {
    description,
    inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }),
    run: (input) => run(schema.parse(input)),
    annotations,
  };
}

function selectedAttempts(flow) {
  return flow.blocks.map(({ id, label, attempts }) => {
    const attempt = latestCurrentAttempt({ attempts });
    return { blockId: id, label, attemptId: attempt?.id, status: attempt?.status ?? 'ready' };
  });
}

function waitingDecision(issue, humanInput, autoplay) {
  if (issue.state === 'needs-approval') return { kind: 'issue-approval', message: 'Approve this issue in Factory.' };
  if (humanInput) {
    const { kind, blockId, message } = humanInput;
    return { kind, blockId, message };
  }
  if (autoplay.mode === 'waiting')
    return { kind: 'route-confirmation', blockId: autoplay.blockId, message: 'Review the waiting block in Factory.' };
  return null;
}

function selectedStatus({ issue, flow, autoplay, humanInput, runRequest, lastBlockingError }) {
  return {
    issue: {
      id: issue.id,
      title: issue.title,
      state: issue.state,
      location: issue.location,
      status: issue.status,
      executionStatus: issue.executionStatus,
      activity: issue.activity,
      closure: issue.closure,
    },
    revision: flow.revision,
    route: { mode: autoplay.mode, blockId: autoplay.blockId, reason: autoplay.reason },
    runRequest,
    blocks: selectedAttempts(flow),
    waiting: waitingDecision(issue, humanInput, autoplay),
    blocker: lastBlockingError,
  };
}

async function closeIssue(registry, input, review) {
  const result = await registry.invoke('issue_dispose', {
    ...input,
    reference: input.issueId,
    action: 'close',
  });
  if (review.preview) return { ...result, status: 'confirmation-required', review: review.preview };
  return result;
}

export function remoteIssueTools(service, { flows, close, archive, requireEditable }) {
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const writes = { readOnlyHint: false, destructiveHint: true };
  const controls = createProjectDiscussTools(service, {
    flows,
    admitMutation: requireEditable,
    localOnly: true,
    remote: true,
  });
  const shared = (name, annotations) => ({
    ...controls.definitions.find((tool) => tool.name === name),
    annotations,
    run: (input) => controls.invoke(name, input),
  });
  return {
    issues_list: shared('issues_list', readOnly),
    issue_read: remoteTool(
      'Read an issue’s saved report by its ID from the open, closed, or archived issue list.',
      selection,
      ({ issueId }) => ({ issueId, report: service.readSavedReport(issueId).content }),
      readOnly
    ),
    issue_create: shared('issue_create', { readOnlyHint: false, destructiveHint: false }),
    issue_edit: shared('issue_edit', writes),
    issue_start: remoteTool(
      'Start the saved route when explicitly requested. Read issues_list with the issue ID for its current revision. Factory still checks approvals and ownership.',
      startInput,
      (input) => controls.invoke('issue_control', { ...input, action: 'play' }),
      writes
    ),
    issue_status: remoteTool(
      'Read the current issue and run status, including a waiting decision or blocker when Factory has one.',
      selection,
      async ({ issueId }) => selectedStatus(await flows().view(issueId, { selectedOnly: true })),
      readOnly
    ),
    issue_close: remoteTool(
      'Close an open issue when explicitly requested. Read issues_list with the issue ID for reportBasis, revision and configured closure reasons. If Factory requires additional confirmation, review it in Factory.',
      closeInput,
      (input) => {
        const review = {};
        const registry = createProjectDiscussTools(service, {
          flows,
          closeIssue: close,
          confirmIssueClosure(preview) {
            review.preview = preview;
            return false;
          },
        });
        return closeIssue(registry, input, review);
      },
      writes
    ),
    issue_archive: remoteTool(
      'Archive a closed issue when explicitly requested. Read its current status before archiving.',
      selection,
      ({ issueId }) => archive({ action: 'archive', issueId, issueIds: [issueId] }),
      writes
    ),
  };
}

export async function callRemoteIssueTool(service, tools, name, input) {
  requireThat(Object.hasOwn(tools, name), 'Choose a registered issue tool.');
  const tool = tools[name];
  requireThat(!service.deploymentDraining || tool.annotations.readOnlyHint, 'Factory is restarting.');
  await ensureProjectStores(service, { display: true });
  const result = await tool.run(input);
  if (!tool.annotations.readOnlyHint) service.flowChanges.notify('flow');
  return result;
}
