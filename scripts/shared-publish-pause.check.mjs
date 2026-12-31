import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareSharedGroup, launchGroup, last, entries } from './shared-publish-fixture.mjs';
import { sharedPause } from './factory-ui/shared-delivery-recovery.mjs';

const leader = '687-issue-686';
const member = '687-issue-687';

async function paused(t) {
  const state = await prepareSharedGroup(t, 687, [leader, member]);
  const { stores, flows } = state;
  const lookup = flows.store.ownerForIssue;
  const artifacts = stores.issueArtifacts.bind(stores);
  stores.issueArtifacts = async (id) => {
    const target = await artifacts(id);
    if (id !== leader) return target;
    return {
      ...target,
      put(args) {
        if (args.mediaType !== 'application/x-git-bundle') return target.put(args);
        stores.issueArtifacts = artifacts;
        flows.store.ownerForIssue = (id) => (id === member ? undefined : lookup(id));
        throw Error('Pause before publication');
      },
    };
  };
  await launchGroup(state);
  return state;
}

test('#687 shared pause confirms the claimed Publish even when the active lookup disappears', async (t) => {
  const state = await paused(t);
  const saved = (await state.stores.readIssue(member)).flow.blocks[2].attempts.at(-1);
  const local = last(state, member);
  t.diagnostic(
    JSON.stringify({
      saved: saved.status,
      local: local.status,
      summary: local.summary,
      original: local.confirmationFailure,
      entries: await entries(state),
    })
  );
  assert.equal(saved.status, 'blocked');
  assert.equal(saved.summary, sharedPause);
});
