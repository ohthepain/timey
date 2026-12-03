import { resolveIssueExecutionSettings } from './issue-execution-settings.mjs';
import { blockExecutionSettings } from './block-models.mjs';

export function mergeRepairExecutionSettings(service, issue, flow, block, overrides = {}) {
  const issueSettings = resolveIssueExecutionSettings(service.root, issue, flow);
  const mergeSettings = blockExecutionSettings(service, issue, flow, block);
  return {
    skill: effectiveSkill(overrides.skill, issueSettings.values.skill),
    model: overrides.model || mergeSettings.model,
    effort: overrides.effort || mergeSettings.effort,
  };
}

function effectiveSkill(configured, inherited) {
  const skill = configured || inherited;
  return skill === 'none' ? null : skill || null;
}
