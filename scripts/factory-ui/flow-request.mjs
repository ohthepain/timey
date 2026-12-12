import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTextDiscussionRuntime } from './discussion-codex.mjs';
import { digest, requireThat } from './common.mjs';
import { redactValue } from './activity.mjs';
import { groupChildScopes, groupChildren } from './issue-group.mjs';

import { requestIssueTypes } from './flow-definitions.mjs';

export function requestGroupDetails(issue, block) {
  if (block.kind !== 'request') return [];
  const detached = groupChildScopes(issue).filter(({ detachedAt }) => detachedAt);
  if (!detached?.length) return [];
  const issueRef = ({ id, title }) => ({ id, title });
  return [
    {
      key: 'subIssueScope',
      label: 'Sub-issue scope',
      value: {
        instructions: 'Exclude detached sub-issues from the clarified request, even if they appear in Your words.',
        attached: groupChildren(issue).map(issueRef),
        detached: detached.map(issueRef),
      },
    },
  ];
}

function isClarificationTransport(method, params) {
  return (
    method === 'ui/transportPhase' &&
    ['initialize', 'thread/start', 'turn/start', 'turn/completed'].includes(params.method) &&
    ['requested', 'replied', 'waiting', 'rejected', 'finished'].includes(params.phase)
  );
}

function countClarificationItem(diagnostic, item) {
  const type = item?.type;
  if (['commandExecution', 'agentMessage', 'reasoning'].includes(type))
    diagnostic.items[type] = (diagnostic.items[type] || 0) + 1;
}

function recordClarificationDiagnostic(diagnostic, startedAt) {
  return ({ method, params = {} }) => {
    if (isClarificationTransport(method, params)) {
      diagnostic.transport.push({ method: params.method, phase: params.phase, elapsedMs: Date.now() - startedAt });
      diagnostic.transport = diagnostic.transport.slice(-32);
    }
    if (method === 'item/started') countClarificationItem(diagnostic, params.item);
  };
}

function requestSchema(values, investigative, details) {
  const confirmedType = details.find(({ key }) => key === 'confirmedType')?.value;
  const compatibleTypes =
    investigative === undefined
      ? requestIssueTypes
      : requestIssueTypes.filter((type) => (type === 'investigation') === investigative);
  const allowedTypes = compatibleTypes.includes(confirmedType) ? [confirmedType] : compatibleTypes;
  return {
    type: 'object',
    properties: Object.fromEntries(
      values.map(({ key }) => [key, key === 'type' ? { type: 'string', enum: allowedTypes } : { type: 'string' }])
    ),
    required: values.map(({ key }) => key),
    additionalProperties: false,
  };
}

function clarifiedFields(output, schema, values) {
  const fields = redactValue(JSON.parse(output));
  requireThat(requestIssueTypes.includes(fields.type), 'Request clarification is missing a valid issue type.');
  requireThat(
    schema.properties.type.enum.includes(fields.type),
    'Request clarification must preserve the master’s work type or confirmed issue type and honor the Investigate annotation.'
  );
  return Object.fromEntries(values.flatMap(({ key }) => (typeof fields[key] === 'string' ? [[key, fields[key]]] : [])));
}

export async function clarifyRequest(
  root,
  definition,
  attempt,
  signal,
  discussion = createTextDiscussionRuntime,
  tools,
  investigative,
  onEvent
) {
  signal.throwIfAborted();
  requireThat(definition?.usable && definition.prompt, 'Request is missing its Markdown system prompt.');
  const values = definition.artifacts.filter(({ kind, key }) => kind === 'value' && key !== 'wording');
  requireThat(
    values.some(({ key }) => key === 'type'),
    'Request Markdown is missing the type artifact.'
  );
  const schema = requestSchema(values, investigative, attempt.details);
  const startedAt = Date.now();
  const diagnostic = { version: 1, stage: 'starting-provider', transport: [], items: {} };
  const recordDiagnostic = recordClarificationDiagnostic(diagnostic, startedAt);
  let ended = false;
  const session = discussion(undefined, {
    root,
    profile: attempt.executionConnection,
    issueId: attempt.executionIssueId,
    tools,
    model: attempt.modelSettings?.model,
    onEvent(event) {
      if (ended) return;
      recordDiagnostic(event);
      onEvent?.(event);
    },
  });
  let timer;
  let cancel;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(Error('Request clarification timed out. Save or refresh Request to try again.')),
        90_000
      );
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    });
    const output = await Promise.race([
      timeout,
      (async () => {
        await session.begin({ task: 'Clarify the request in the supplied fields.' }, definition.prompt);
        signal.throwIfAborted();
        diagnostic.stage = 'generating-fields';
        return session.ask(
          JSON.stringify(
            Object.fromEntries(
              attempt.details.filter((detail) => detail.value !== undefined).map(({ key, value }) => [key, value])
            )
          ),
          [],
          schema
        );
      })(),
    ]);
    signal.throwIfAborted();
    diagnostic.stage = 'parsing-response';
    const published = clarifiedFields(output, schema, values);
    if (definition.artifacts.some(({ key }) => key === 'wording'))
      published.wording = attempt.details.find(({ key }) => key === 'wording')?.value || '';
    const path = join(root, '.issues/factory-ui/flow-evidence', attempt.id, 'output.txt');
    const body = JSON.stringify(published, null, 2);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, { mode: 0o600 });
    const proof = { path, label: 'Clarified request', sha256: digest(body) };
    return {
      summary: published.goal || 'Clarified the request.',
      output: body,
      evidence: [proof],
      artifacts: { values: published, files: { response: proof } },
    };
  } catch (error) {
    const path = join(root, '.issues/factory-ui/flow-evidence', attempt.id, 'diagnostic.json');
    const body = JSON.stringify({ ...diagnostic, elapsedMs: Date.now() - startedAt }, null, 2);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, { mode: 0o600 });
    error.evidence = [
      ...(error.evidence || []),
      { path, label: 'Request clarification diagnostic', sha256: digest(body) },
    ];
    throw error;
  } finally {
    ended = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    session.close();
  }
}
