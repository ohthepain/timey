import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ciSuiteId, ciSuites } from '../verify-ci-suites.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { git } from './common.mjs';

import { readCandidatePlans, readCompatibilityPlan } from './compatibility-repair-plan.mjs';

const records = '.github/pr-repair-tests/';
const sharedBrowser =
  /^scripts\/(?:flow-browser(?:-fixture|-routes|-scenario-fixture)\.mjs|factory-ui\/(?:flow\.(?:html|css|js)|(?:index\.html|http\.mjs|service\.mjs)))$/;
const verifier =
  /^(?:\.github\/(?:actions\/verify-suite\/|workflows\/test\.yml$)|scripts\/(?:verify[.-]|pr-repair-tests[.-])|(?:pnpm-lock\.yaml|package\.json|\.nvmrc)$)/;
const recovery =
  /^scripts\/(?:flow-executor\.check\.mjs|factory-ui\/(?:flow-(?:executor|merge|update-branch|repair-evidence)|delivery-connection)[.-])/;

const relatedCases = [
  [
    'flow-controls-store-outage',
    null,
    /^scripts\/(?:(?:factory-server-control|boss-run-queue|issue-delivery)\.check\.mjs|factory-ui\.mjs|factory-ui\/(?:index\.html|project-issues\.(?:html|css)|server-control-ui\.js|(?:boss-runtime|boss-run-queue|flow-run-capacity|flow-service|http|runtime|service|server-action|server-control|stores\/classic-operation)\.mjs))$/,
  ],
  ['ci-verification-snapshot', 'early', verifier],
  ['ci-merge-recovery-and-verification', null, /^(?:scripts\/verify\.check\.mjs|\.githooks\/)/],
  ['retro-merge-retry', null, recovery],
  [
    'flow-master-hierarchy',
    'flow-browser-1',
    /(?:master-issues|stacked-master|issue-hierarchy|issue-group|flow-grouping|project-issues|inbox-(?:drag|rows))/,
  ],
  ['ci-investigation-toolbar', 'flow-browser-1', /(?:investigation|flow-browser-project-home)/],
  [
    'flow-investigation-after-annotations',
    'flow-browser-1',
    /(?:investigation|issue-annotations|flow-browser-project-home)/,
  ],
  ['flow-interface-state', 'flow-browser-1b', /(?:interface-state|sidebar-labels|sidebar-.*[.]js|local-notes)/],
  [
    'ordered-work-replay-target-conflict',
    null,
    /^scripts\/(?:flow-browser(?:-(?:attribution\.check|project-discuss|fixture|routes|scenario-fixture))?|flow-executor\.check|browser-(?:response-origin|scenario-policy))\.mjs$/,
  ],
  [
    'flow-action-list-toggle',
    'flow-browser-1b',
    /(?:action-list|actions-menu|activity-ui|factory-header|project-header|project-settings)/,
  ],
  [
    'flow-inbox-discuss-pause',
    'flow-browser-1b',
    /(?:discuss|flow-browser-inbox|flow-save-state|chat-|composer|conversation|inbox-)/,
  ],
];

function relatedCaseNames(paths, failedSuites) {
  const browserChanged = paths.some((path) => sharedBrowser.test(path));
  const legacyDiscuss = failedSuites.has('flow-browser-1') ? ['flow-inbox-discuss-pause'] : [];
  return relatedCases
    .filter(([_, suite, matches]) => failedSuites.has(suite) || paths.some((path) => matches.test(path)))
    .map(([name]) => name)
    .concat(
      legacyDiscuss,
      browserChanged ? relatedCases.filter(([, suite]) => suite?.startsWith('flow-browser')).map(([name]) => name) : []
    );
}

function jobKey({ runId, jobId } = {}) {
  return jobId ? `${runId}/${jobId}` : null;
}

function candidateRecords(checkout, { head, shared }, paths, selected, jobs) {
  const changed = new Set(paths.filter((path) => path.startsWith(records)));
  const jobKeys = new Set(jobs.map(jobKey).filter(Boolean));
  const manifests = git(checkout, 'ls-tree', '-r', '--name-only', '-z', head, '--', records)
    .split('\0')
    .filter((path) => path && (jobKeys.size || changed.has(path) || selected.has(path)));
  return readCandidatePlans(checkout, head, manifests, shared && jobKeys.size > 0).filter(
    ({ path, record }) => changed.has(path) || selected.has(path) || jobKeys.has(jobKey(record.source))
  );
}

function recordRunsInCheckout(checkout, policy, { command }) {
  const scripts = command.filter((arg) => arg.startsWith('scripts/'));
  if (!scripts.every((path) => existsSync(join(checkout, path)))) return false;
  if (command[1] !== 'scripts/flow-browser.mjs') return true;
  return command.slice(2).every((flag) => policy.isCiPart(flag) || policy.isSelector(flag));
}

function installedRecords(checkout, head, selected, checks) {
  const present = new Set(checks.map(({ path }) => path));
  const policy = candidateBrowserTestPolicy(checkout, head);
  return [...selected]
    .filter((path) => !present.has(path))
    .map((path) => ({ path, ...readCompatibilityPlan(path) }))
    .filter(({ record }) => recordRunsInCheckout(checkout, policy, record));
}

function selectedRecords(comparison, paths, failedSuites) {
  const selected = new Set(relatedCaseNames(paths, failedSuites).map((name) => records + name + '.json'));
  if (
    comparison.shared &&
    paths.some((path) =>
      /^scripts\/factory-ui\/(?:delivery-playback|route-playback|flow-merge-recovery)\.mjs$/.test(path)
    )
  ) {
    for (const name of [
      'flow-controls-store-outage',
      'shared-playback-night-delivery',
      'shared-playback-night-retry',
      'shared-playback-recovery',
      'boss-dependent-start-restart',
      'factory-deploy-startup',
    ]) {
      selected.add(records + name + '.json');
    }
  }
  return selected;
}

export function affectedCIRecords(checkout, comparison, paths, jobs) {
  const { head, target } = comparison;
  const failedSuites = new Set(jobs.map(({ name }) => ciSuiteId(name)).filter(Boolean));
  const selected = selectedRecords(comparison, paths, failedSuites);
  const checks = candidateRecords(checkout, comparison, paths, selected, jobs);
  const snapshot = paths.some((path) => verifier.test(path)) || failedSuites.has('early');
  return {
    snapshot: snapshot && {
      name: ciSuites.early.name + ' snapshot',
      command: ['node', 'scripts/verify.mjs', '--ci-suite', 'early', '--base', target],
    },
    checks: [...checks, ...installedRecords(checkout, head, selected, checks)],
  };
}
