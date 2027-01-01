import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { digest, git, requireThat } from './common.mjs';
import { latestCurrentAttempt } from './flow-block-data.mjs';
import { pairing } from './device-authority.mjs';
import { readStoreConfig } from './stores/config.mjs';

function bindings() {
  return join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'factory-codex', 'bindings');
}

export function deviceBindingPath(checkout) {
  const common = git(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return join(bindings(), digest(realpathSync(common)) + '.json');
}

const hostedOnly = 'Publish and merge this connected project through its hosted Factory service.';

function requireServiceCheckout(directory) {
  requireThat(!statSync(deviceBindingPath(directory), { throwIfNoEntry: false }), hostedOnly);
}

function requireAuthorizedRunner(service, profile) {
  const devices = service.codexDevices;
  requireThat(devices?.hosted && profile.projectId === readStoreConfig(service.root).projectId, hostedOnly);
  devices.requireOperator(profile.operatorId);
  if (profile.machine === 'local') pairing(service, profile);
}

export function requireDeliveryAuthority(service, ctx, workspace) {
  checkBindings(service, workspace);
  for (const block of ctx.flow.blocks.filter((b) => ['work', 'merge'].includes(b.kind))) {
    const profile = latestCurrentAttempt(block)?.executionConnection;
    if (profile) requireAuthorizedRunner(service, profile);
  }
}
function checkBindings(service, workspace) {
  if (statSync(bindings(), { throwIfNoEntry: false })) {
    requireServiceCheckout(service.root);
    requireServiceCheckout(workspace.checkout);
  }
}
