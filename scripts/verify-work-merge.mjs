const mergeVerificationPaths = new Set([
  'scripts/factory-ui/flow-delivery.mjs',
  'scripts/factory-ui/flow-executor.mjs',
  'scripts/factory-ui/flow-merge.mjs',
  'scripts/factory-ui/flow-merge-conflicts.mjs',
  'scripts/factory-ui/flow-merge-github.mjs',
  'scripts/factory-ui/flow-merge-identity.mjs',
  'scripts/factory-ui/flow-merge-recovery.mjs',
  'scripts/factory-ui/flow-merge-state.mjs',
  'scripts/factory-ui/flow-update-branch.mjs',
  'scripts/factory-ui/flow-verification.mjs',
  'scripts/factory-ui/strategy-provider.mjs',
  'scripts/factory-ui/strategy-publication.mjs',
  'scripts/factory-ui/strategy-readiness.mjs',
  'scripts/factory-ui/strategy-target.mjs',
  'scripts/browser-scenario-policy.mjs',
  'scripts/flow-browser.mjs',
  'scripts/flow-browser-merge-target-update.mjs',
  'scripts/flow-executor.check.mjs',
  'scripts/verify.mjs',
  'scripts/verify-work-sharing.mjs',
  'scripts/verify-work-merge.mjs',
]);

export const workMergeBrowser = 'work-merge-ordering';

export function workMergeChecks(changedFiles) {
  if (!changedFiles.some((path) => mergeVerificationPaths.has(path))) return [];
  return [
    [workMergeBrowser, 'scripts/flow-browser.mjs', '--ci-part=2', '--merge-target-update'],
    [
      'work-merge-artifact-replay',
      '--test',
      '--test-name-pattern=^Merge retains repaired check results and earlier Work proof through the Artifact store$',
      'scripts/flow-executor.check.mjs',
    ],
  ];
}
