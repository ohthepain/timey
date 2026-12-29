import { redactValue } from './activity.mjs';

function safeName(value) {
  if (!value) return '(missing)';
  if (typeof value !== 'string') return '[redacted]';
  if (
    [
      !/^[\w.-]+(?:\/[\w.-]+)*$/.test(value),
      /gh[pousr]_|github_pat_|token|secret|password|credential|[a-z0-9]{32}/i.test(value),
      redactValue(value) !== value,
    ].some(Boolean)
  )
    return '[redacted]';
  return value;
}

export function timingBranch(flow, branch) {
  return flow.bossRepair ? safeName(branch) : branch;
}

export function requireRepairDestination(repair, target, configured) {
  if (!configured.branch) mismatch('The configured branch is missing', target.branch, configured.branch);
  const settings = [
    ['branch', target.branch, configured.branch],
    ['remote', target.remote, configured.remote],
    ['repository', repair.repository, configured.repository],
  ];
  for (const [name, saved, current] of settings) {
    if (saved !== current) mismatch(`The ${name} differs`, saved, current);
  }
}

function mismatch(reason, saved, current) {
  throw Error(
    `The protected GitHub destination for this Boss repair changed. ${reason}. ` +
      `Expected (saved) ${safeName(saved)}, observed (configured) ${safeName(current)}.`
  );
}
