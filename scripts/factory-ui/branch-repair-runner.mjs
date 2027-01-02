import { recoverVerification, failureKind } from './delivery-recovery.mjs';
import { importedOperations, projectInstructions } from './import-operations.mjs';
import { executionPermissionInstructions } from './execution-permissions.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createIssueChatConnection, attachIssueChat } from './issue-chat-runtime.mjs';
import { listAvailableSkills, selectedSkills, skillInputs } from './skills.mjs';
import { runWorkVerification, workVerificationScript } from './flow-verification.mjs';
import { executeCommand } from './flow-executor.mjs';
import { modelManifest } from './flow-block-data.mjs';
import { requireThat } from './common.mjs';

export async function runBranchRepair(input, options = {}) {
  const { run, root, definition, signal, progress, step, retain } = input;
  const { checkout, modelSettings } = run;
  const connection = options.connection || createIssueChatConnection({ root, ...modelSettings });
  const binding = {};
  let turnPending = false;
  const stop = () => connection.close();
  signal.addEventListener('abort', stop, { once: true });
  connection.onEvent = ({ method, params }) => {
    if (method === 'item/started' && params?.item?.command) step(params.item.command);
    if (method === 'item/agentMessage/delta') progress(params.delta || '');
    if (method === 'ui/approval') {
      progress(
        'The repair needs provider permission or human input. Stop and review the retained request before retrying.\n'
      );
      connection.close();
    }
  };
  try {
    let failure = 'Run the blocking checks and repair their failures.';
    const instructions = [
      definition.prompt,
      executionPermissionInstructions,
      'This run prepares a candidate for explicit human approval. Do not publish, merge, commit in another checkout, or apply the repair to the original issue branch.',
      'The checkout is an isolated snapshot including the user’s uncommitted changes. Keep all work here. Keep checks and thresholds enabled. You may correct analyzer inputs when actual consumers prove they are incomplete; demonstrate that genuinely unused code still fails.',
      repairInstructions(run),
    ].join('\n\n');
    signal.throwIfAborted();
    await connection.ready();
    signal.throwIfAborted();
    const availableSkills = await listAvailableSkills(connection, checkout);
    const skills = selectedSkills(availableSkills, definition.defaultSkill ? [definition.defaultSkill] : []);
    const thread = await (options.attach || attachIssueChat)(
      connection,
      checkout,
      binding,
      (changes) => {
        Object.assign(binding, changes);
        retain({ threadId: binding.threadId, startup: binding.startup });
      },
      'workspace-write',
      instructions
    );
    for (let round = 1; round <= 3; round++) {
      signal.throwIfAborted();
      step(`Repairing branch (${round}/3)`);
      turnPending = true;
      const output = await connection.turn(thread, checkout, failure, undefined, skillInputs(skills), modelSettings);
      turnPending = false;
      progress(output + '\n');
      const reportedFailure = modelManifest(output).failure;
      if (typeof reportedFailure === 'string' && reportedFailure.trim()) throw Error(reportedFailure.trim());
      signal.throwIfAborted();
      failure = await checkBranchRepair(input, round, options.verify || runWorkVerification);
      if (!failure) return;
    }
  } catch (error) {
    if (turnPending && !error.turnRejected && !['completed', 'failed', 'interrupted'].includes(error.terminalStatus))
      error.uncertain = true;
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    connection.close();
  }
}

async function checkBranchRepair({ run, signal, progress, step, retain }, round, verify) {
  step(checkLabel());
  const execute = (command) =>
    executeCommand({ ...command, signal: AbortSignal.any([command.signal, AbortSignal.timeout(900000)]) });
  try {
    const ctx = { signal, onProgress: progress };
    const workspace = { checkout: run.checkout, base: run.comparisonBase };
    const result = await recoverVerification({
      ctx,
      workspace,
      folder: join(run.folder, `checks-${round}`),
      verify: (dir, verificationRetry) => verify({ ...ctx, verificationRetry }, workspace, dir, execute),
    });
    retain({ checks: result.evidence });
    return null;
  } catch (error) {
    if (
      [
        !error.verificationFailure,
        round === 3,
        signal.aborted,
        error.recoveryStopped,
        failureKind(error) === 'permission',
      ].some(Boolean)
    )
      throw error;
    const logs = (error.evidence || []).map(({ path }) => readFileSync(path, 'utf8').slice(-16000));
    return `Repair the failed prerequisite checks. Preserve the behavior and coverage they protect.\n${logs.join('\n')}`;
  }
}

function activeTurn(thread) {
  return thread.turns?.some(({ status }) => status === 'inProgress');
}

function idleRepairThread(thread) {
  return thread.status?.type === 'idle' && !activeTurn(thread);
}

async function loadRepairThread(connection, { threadId, checkout }) {
  const read = async () => (await connection.call('thread/read', { threadId, includeTurns: true })).thread;
  const thread = await read();
  if (thread.status?.type !== 'notLoaded' || activeTurn(thread)) return thread;
  await connection.call('thread/resume', {
    threadId,
    cwd: checkout,
    sandbox: 'read-only',
    approvalPolicy: 'never',
    excludeTurns: true,
  });
  return read();
}

export async function reconcileBranchRepair(record, options = {}) {
  if (!record.threadId) {
    requireThat(
      !record.startup,
      'Chat creation was uncertain. Reconcile the original provider session before retrying.'
    );
    return;
  }
  const connection = options.connection || createIssueChatConnection();
  try {
    await connection.ready();
    const thread = await loadRepairThread(connection, record);
    requireThat(
      idleRepairThread(thread),
      'The original repair worker is still active or uncertain. Stop it before retrying.'
    );
  } finally {
    connection.close();
  }
}

function repairInstructions(run) {
  const operations = importedOperations(run.checkout);
  return operations
    ? 'Commit the repair in this detached snapshot before verification. Repair the approved project checks. ' +
        projectInstructions(operations)
    : `Comparison base: ${run.comparisonBase}. Blocking check command: ${JSON.stringify([process.execPath, workVerificationScript, '--work-checks', '--base', run.comparisonBase])}.`;
}

function checkLabel() {
  return process.env.FACTORY_IMPORT_ROOT
    ? 'Checking reviewed project commands'
    : 'Checking branch formatting and Fallow';
}
