import { readFileSync } from 'node:fs';
import { digest, requireThat } from './common.mjs';
import { sameOwner } from './stores/coordination.mjs';

const terminalCommand = (item) => ['completed', 'failed', 'declined'].includes(item.status);

function recordCommand({ pending, commands }, method, item) {
  requireThat(item.type, 'Missing journal item type.');
  if (item.type !== 'commandExecution') return;
  requireThat([typeof item.id === 'string', item.id].every(Boolean), 'Missing command identity.');
  if (method === 'item/started') {
    requireThat(!pending.has(item.id), 'Duplicate command start.');
    pending.add(item.id);
  } else {
    requireThat(terminalCommand(item), 'Unresolved command result.');
    requireThat(!commands.has(item.id), 'Duplicate command result.');
    commands.set(item.id, item.status);
    pending.delete(item.id);
  }
}

function recordEvent(state, { method, params = {} }, turn) {
  requireThat(method, 'Missing journal event.');
  const { threadId = turn.threadId } = params;
  const ids = [params.turnId, params.turn?.id].filter((id) => id != null);
  requireThat(threadId === turn.threadId, 'Different provider thread.');
  requireThat(
    ids.every((id) => id === turn.turnId),
    'Different provider turn.'
  );
  const matches = [params.threadId === turn.threadId, ids.length].every(Boolean);
  if (matches) state.matched = true;
  if (['item/started', 'item/completed'].includes(method)) {
    requireThat(matches, 'Unidentified item.');
    recordCommand(state, method, params.item);
  }
}

function recordProgress(state, line, turn) {
  const record = JSON.parse(line);
  requireThat(record.sequence === ++state.sequence, 'Incomplete journal.');
  if (record.kind === 'output') return;
  requireThat(record.kind === 'provider', 'Unknown progress record.');
  const { method, params } = record.event;
  if (method === 'turn/completed') requireThat(params.turn.status === 'interrupted', 'Conflicting provider result.');
  if (method === 'item/commandExecution/outputDelta')
    requireThat(state.pending.has(params.itemId), 'Untracked command.');
  recordEvent(state, record.event, turn);
}

function settledWorkJournal(path, turn) {
  const journal = readFileSync(path, 'utf8');
  if (!journal.endsWith('\n')) return;
  const state = { pending: new Set(), commands: new Map(), matched: false, sequence: 0 };
  for (const line of journal.slice(0, -1).split('\n')) recordProgress(state, line, turn);
  if ([state.matched, !state.pending.size].every(Boolean)) return { hash: digest(journal), commands: state.commands };
}

export function workJournal({ stores, claim }, receipt) {
  const journal = stores.openJournal(claim);
  requireThat(sameOwner(journal.owner, claim), 'Different journal owner.');
  try {
    const evidence = settledWorkJournal(journal.path, receipt);
    requireThat(evidence, 'Unsettled Work journal.');
    return evidence;
  } catch (error) {
    if (error.code === 'ENOENT' && journal.sequence === 0) return null;
    throw error;
  }
}
