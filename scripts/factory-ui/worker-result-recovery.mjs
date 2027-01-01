import { recoverDeviceTurn } from './device-turn.mjs';
import { requireConnectionOwner } from './openai-operator.mjs';
import { CodexConnection } from './codex.mjs';
import { selectedWorkerTurn } from './worker-turn.mjs';
import { requireThat } from './common.mjs';

export function parseWorkerResult(text) {
  const result = JSON.parse(text);
  requireThat(
    result &&
      ['completed', 'blocked', 'failed'].includes(result.outcome) &&
      typeof result.implementation_complete === 'boolean' &&
      typeof result.summary === 'string' &&
      typeof result.evidence === 'string' &&
      Array.isArray(result.remaining) &&
      result.remaining.every((x) => typeof x === 'string') &&
      Array.isArray(result.artifacts) &&
      result.artifacts.every((x) => x && typeof x.path === 'string' && typeof x.sha256 === 'string'),
    'Worker returned an invalid result.'
  );
  return result;
}

function workerTurnId(run) {
  return (
    run.completedTurnId ||
    [...(run.events || [])]
      .reverse()
      .map((e) => e.params?.turnId || e.params?.turn?.id)
      .find(Boolean)
  );
}

// Recovery observes the original assignment; it never starts implementation.
export async function recoverWorkerText(service, run, error, options = {}) {
  if (!/invalid protocol data|disconnected|(?:turn\/start|initialize) did not respond/i.test(error.message))
    throw error;
  requireThat(run.kind === 'worker' && run.threadId, error.message);
  requireConnectionOwner(run.executionConnection);
  if (run.threadId.startsWith('device-')) return recoveredDeviceResult(service, run);
  const turnId = workerTurnId(run);
  requireThat(
    turnId,
    'Cannot identify the interrupted assignment turn. Reconcile its saved chat; no replacement was started.'
  );
  const cli =
    options.connection ||
    new CodexConnection({
      root: service.root,
      profile: run.executionConnection,
      command: service.codex.command,
      args: service.codex.args,
    });
  const deadline = Date.now() + (options.waitMs ?? 900000);
  service.store.update(run, {
    summary: 'Connection lost. Checking the original worker turn; no replacement is being started.',
    recoveryCause: error.message,
  });
  try {
    await cli.ready();
    let attached = false;
    for (;;) {
      let turn;
      try {
        turn = await selectedWorkerTurn(cli, run.threadId, turnId);
      } catch (error) {
        if (attached || !/not loaded|no rollout found/i.test(error.message)) throw error;
        await cli.resume(run.threadId, run.checkout);
        attached = true;
        continue;
      }
      if (turn.status === 'completed') {
        const text = turn.items?.filter((x) => x.type === 'agentMessage' && x.phase !== 'commentary').at(-1)?.text;
        requireThat(typeof text === 'string' && text.trim(), 'The completed worker has no final result to recover.');
        service.store.update(run, { completedTurnId: turn.id, recoveredTurnId: turn.id });
        return { text, cli };
      }
      requireThat(
        turn.status === 'inProgress' && Date.now() < deadline,
        'The original worker has not completed. Its chat and checkout are retained; no duplicate work or draft was created.'
      );
      const summary = 'The original worker is still running. Waiting for its result without restarting implementation.';
      if (run.summary !== summary) service.store.update(run, { summary });
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 5000));
    }
  } catch (error) {
    if (!options.connection) cli.close();
    throw error;
  }
}

export async function readWorkerResult(service, run, text) {
  try {
    return parseWorkerResult(text);
  } catch (error) {
    service.store.update(run, {
      rejectedWorkerResult: text,
      summary: 'The worker returned an invalid result. Its chat and checkout are retained for manual attention.',
    });
    throw Error('Invalid worker result. Review the retained output and retry manually. ' + error.message);
  }
}

async function recoveredDeviceResult(service, run) {
  const terminal = await recoverDeviceTurn(
    service,
    run.threadId,
    run.executionConnection,
    run.checkout,
    run.deviceAttemptId
  );
  requireThat(terminal.status === 'completed', 'The paired worker did not complete its turn.');
  service.store.update(run, { completedTurnId: terminal.turnId, recoveredTurnId: terminal.turnId });
  return { text: terminal.output };
}
