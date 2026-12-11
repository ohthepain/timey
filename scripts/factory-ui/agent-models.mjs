import { requireThat } from './common.mjs';

export const antigravityModelPrefix = 'google:antigravity/';
const antigravityThreadPrefix = 'google:antigravity-';

const nativeModels = [
  { id: 'anthropic:sonnet', name: 'Claude Sonnet', provider: 'anthropic', model: 'sonnet', supportsEffort: false },
  { id: 'anthropic:opus', name: 'Claude Opus', provider: 'anthropic', model: 'opus', supportsEffort: false },
  { id: 'google:pro', name: 'Gemini Pro', provider: 'google', model: 'pro', supportsEffort: false },
  { id: 'google:flash', name: 'Gemini Flash', provider: 'google', model: 'flash', supportsEffort: false },
];

export function agentModel(id) {
  const native = nativeModels.find((entry) => entry.id === id);
  if (native) return native;
  const match = /^(google:antigravity\/|anthropic:|google:(?!antigravity\/))([a-zA-Z0-9][a-zA-Z0-9._/-]{0,170})$/.exec(
    id || ''
  );
  if (match) return nativeAgentModel(id, match);
  requireThat(!id || !id.includes(':'), 'Choose a listed model. Custom providers and endpoints are not supported.');
  return { id, provider: 'codex', model: id, supportsEffort: true };
}

function nativeAgentModel(id, [, prefix, model]) {
  if (prefix === antigravityModelPrefix)
    return { id, provider: 'google', agent: 'antigravity', model, supportsEffort: false };
  return { id, provider: prefix.slice(0, -1), model, supportsEffort: false };
}

export function sessionProvider(threadId) {
  if (threadId?.startsWith('anthropic:')) return 'anthropic';
  if (threadId?.startsWith('google:')) return 'google';
  return 'codex';
}

export function sessionAgent(threadId) {
  return threadId?.startsWith(antigravityThreadPrefix) ? 'antigravity' : sessionProvider(threadId);
}

export function modelAgent(model) {
  const selection = agentModel(model);
  return selection.agent || selection.provider;
}

export function nativeThreadId(selection, id) {
  return selection.agent === 'antigravity' ? antigravityThreadPrefix + id : `${selection.provider}:${id}`;
}
