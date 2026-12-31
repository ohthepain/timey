import { requireThat } from './common.mjs';
import { assertPublicationIdle } from './flow-delivery.mjs';

function latestDraftActor(current) {
  const { timelineItems } = current ?? {};
  return timelineItems?.nodes?.at(0)?.actor?.id;
}

async function requireFactoryDraft(provider, pr) {
  const query = `query($id:ID!) {
    node(id:$id) { ... on PullRequest {
      isDraft headRefOid
      timelineItems(last:1,itemTypes:[CONVERT_TO_DRAFT_EVENT,READY_FOR_REVIEW_EVENT]) {
        nodes { ... on ConvertToDraftEvent { actor { ... on Bot { id } } } }
      }
    } }
  }`;
  const response = await provider.gh(['api', 'graphql', '-f', 'query=' + query, '-f', 'id=' + pr.node_id]);
  const current = JSON.parse(response).data?.node;
  const event = latestDraftActor(current);
  requireThat(
    [current?.isDraft, current?.headRefOid === pr.head.sha, pr.user.node_id, event === pr.user.node_id].every(Boolean),
    'Factory could not confirm it paused this PR. Review the draft on GitHub.'
  );
}

async function inspectDraft(provider, workspace, number, login) {
  const pr = await provider.inspect(number);
  requireThat(pr, 'The delivery PR is unavailable.');
  requireThat(
    [pr.number === number, pr.node_id, pr.user?.login === login, pr.head?.sha === workspace.deliveryHead].every(
      Boolean
    ),
    'The paused delivery PR, author or head changed. Reconcile the PR before continuing.'
  );
  await assertPublicationIdle(provider, pr, workspace.branch);
  requireThat(typeof pr.draft === 'boolean', 'GitHub did not confirm the PR draft state.');
  if (pr.draft) await requireFactoryDraft(provider, pr);
  return pr;
}

export async function reviewPausedSlot(boss, id, provider) {
  const read = await boss.store.get(boss.key);
  const { value: target } = read;
  const { deliveryGroups = {} } = target;
  const group = deliveryGroups[id];
  if ([!group?.slotReview, target.owner, Object.keys(target.writes).length].some(Boolean)) return;
  const entry = target.deliveries.find((row) => row.issue === group.leader);
  if ([group.mergeIntent, entry.state !== 'paused'].some(Boolean)) return;
  await confirmIdleGroup(group, entry, provider);
  delete group.slotReview;
  await boss.save(read.revision, target);
}

async function confirmIdleGroup(group, entry, provider) {
  const { slug } = await provider.credentials.session();
  const workspace = { branch: entry.candidate.branch, deliveryHead: group.pr.head };
  const pr = await inspectDraft(provider, workspace, group.pr.pr, slug + '[bot]');
  requireThat(
    [pr.html_url === group.pr.url, pr.auto_merge === null, pr.base.ref === group.branch].every(Boolean),
    'Check the original PR and auto-merge setting.'
  );
  const { draft = false } = group;
  const expected = group.draftIntent ?? draft;
  requireThat(pr.draft === expected, 'The draft update is unconfirmed. Check the original PR.');
  group.draft = expected;
  delete group.draftIntent;
}

export async function setDeliveryDraft(provider, workspace, prNumber, draft, authorize) {
  requireThat(
    [provider.credentials, workspace.deliveryHead].every(Boolean),
    'Pausing or resuming requires GitHub App credentials and the saved PR head.'
  );
  const { slug } = await provider.credentials.session();
  const inspect = () => inspectDraft(provider, workspace, prNumber, slug + '[bot]');
  const before = await inspect();
  await authorize();
  if (before.draft === draft) return before;
  const failure = await mutateDraft(provider, before, draft);
  const after = await inspect();
  await authorize();
  requireThat(after.node_id === before.node_id, 'The delivery PR changed during the draft update.');
  if (after.draft !== draft) throw failure ?? Error('GitHub did not confirm the delivery PR draft update.');
  return after;
}

async function mutateDraft(provider, before, draft) {
  const action = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview';
  const mutation = `mutation($id:ID!) { ${action}(input:{pullRequestId:$id}) { pullRequest { id } } }`;

  try {
    await provider.gh(['api', 'graphql', '-f', 'query=' + mutation, '-f', 'id=' + before.node_id]);
  } catch (error) {
    return error;
  }
}
