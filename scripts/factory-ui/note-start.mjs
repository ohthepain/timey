import { digest, requireThat } from './common.mjs';
import { runnableTicket } from './flow-run-capacity.mjs';
import { playbackCurrent, readPlayback } from './route-playback.mjs';
import { createProjectDiscussTools } from './project-discuss-tools.mjs';

const held = 'Playback changed, paused or stopped. Review the linked issue before continuing.';

function requireIdle(flow, playback, decision) {
  requireThat(!playback && !decision, held);
  requireThat(
    !flow.blocks.some((block) => block.attempts.length),
    'This issue has already run. Check its history before continuing.'
  );
}

async function queued(flows, ticket = {}, state, issue, flow) {
  if (ticket.kind !== 'route') return false;
  const stores = flows.service.projectStores;
  return [
    !ticket.session,
    runnableTicket(flows.runCapacity, ticket, stores.coordination.runnerId),
    ticket.runId === state.runId,
    ticket.revision === state.revision,
    ticket.revision === flow.revision,
    !state.ticketId || state.ticketId === ticket.id,
    !ticket.dependencies,
    ticket.reason === 'Waiting for Run capacity.',
    issue.state !== 'needs-approval',
    !ticket.reviewedReportDigest || ticket.reviewedReportDigest === digest(issue.content),
    await playbackCurrent(stores, flow, ticket.playbackGeneration),
  ].every(Boolean);
}

async function currentPlayback(service, flows, issueId, state) {
  const decision = (await readPlayback(service.projectStores, issueId))?.value;
  const playback = flows.autoplay.get(issueId) ?? {};
  requireThat(!playback.userPaused, held);
  requireThat(!playback.stopRequested, held);
  if (decision) {
    requireThat(decision.action === 'play', held);
    requireThat(decision.runId === state.runId, held);
  }
  return playback;
}

function admittedAttempt(flow, state) {
  return flow.blocks
    .flatMap((block) => block.attempts)
    .find((attempt) => !attempt.invalidatedAt && attempt.playbackRunId === state.runId);
}

function unconfirmedReason(playback, failure) {
  return failure || playback.reason || 'Start is unconfirmed or cancelled. Check the linked issue and its Run queue.';
}

async function reconcile(service, flows, issueId, state, failure) {
  const ticket = await flows.runCapacity.queue()?.find(issueId);
  const playback = await currentPlayback(service, flows, issueId, state);
  const issue = flows.selected(issueId);
  const flow = flows.read(issue);
  const admitted = admittedAttempt(flow, state);
  if (admitted) return { ...state, attemptId: admitted.id };
  requireThat(playback.mode !== 'waiting', 'Approval required before Start. Review the linked issue.');
  if (await queued(flows, ticket, state, issue, flow)) return { ...state, ticketId: ticket.id };
  throw Error(unconfirmedReason(playback, failure));
}

async function submit(service, flows, issueId, save, signal, options) {
  let state;
  let failure;
  const flow = flows.read(flows.selected(issueId));
  const revision = flow.revision;
  const tools = createProjectDiscussTools(service, {
    ...options,
    initialPlay(runId, playback, decision) {
      signal.throwIfAborted();
      requireIdle(flow, playback, decision);
      state = { runId, revision };
      save(state);
    },
  });
  requireIdle(flow, flows.autoplay.get(issueId), await readPlayback(service.projectStores, issueId));
  try {
    const response = await tools.invoke('issue_control', { action: 'play', issueId, revision });
    failure = response.error;
  } catch (error) {
    if (!state) throw error;
    failure = error.message;
  }
  requireThat(state, failure || 'Another Start is pending. Check the linked issue.');
  return { state, failure };
}

export async function startNoteIssue(service, issueId, attempt, save, signal, options = {}) {
  const flows = options.flows?.() || service.flows;
  signal.throwIfAborted();
  const { state, failure } = attempt
    ? { state: attempt }
    : await submit(service, flows, issueId, save, signal, options);
  const result = await reconcile(service, flows, issueId, state, failure);
  save(result);
  signal.throwIfAborted();
  return result;
}
