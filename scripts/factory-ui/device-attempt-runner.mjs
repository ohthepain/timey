import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createDiscussionRuntime, createTextDiscussionRuntime } from './discussion-codex.mjs';
import { portableDeviceInputs } from './device-turn.mjs';
import { cleanEnvironment, digest, readJson, requireThat, writeJson } from './common.mjs';
import { redactValue } from './activity.mjs';
import { withDiagnosticContext } from './diagnostic-activity.mjs';
import { collectDeviceContribution, deviceWorktree } from './device-contribution.mjs';
import { createIssueChatConnection, attachIssueChat } from './issue-chat-runtime.mjs';
import { listAvailableSkills, selectedSkills, skillInputs } from './skills.mjs';

function journal(path, assignment, device) {
  const saved = existsSync(path) ? readJson(path) : { assignment, events: [], acknowledged: 0, ownerPid: process.pid };
  requireThat(saved.assignment.id === (assignment.id ?? assignment.resume), 'Recover the original assignment.');
  requireThat(
    ['operatorId', 'projectId', 'runnerId'].every((key) => saved.assignment.connection[key] === device[key]),
    'Recover the matching original device journal.'
  );
  if (saved.ownerPid !== process.pid)
    requireThat(!activePid(saved.ownerPid), 'The original device process still owns this attempt.');
  saved.ownerPid = process.pid;
  const save = () => writeJson(path, saved);
  function emit(event) {
    requireThat(
      Buffer.byteLength(JSON.stringify(event)) < 46 * 1024 * 1024,
      'The device result exceeds the signed transfer limit.'
    );
    if (event.type === 'terminal' && saved.turnUsage) event.turnUsage = saved.turnUsage;
    saved.events.push({ sequence: saved.events.length + 1, ...event });
    save();
  }
  save();
  return { saved, save, emit };
}

function toolBridge(task, emit) {
  const pending = new Map();
  return {
    pending,
    tools: task.tools?.length && {
      definitions: task.tools,
      invoke(name, args) {
        const id = randomUUID();
        const wait = Promise.withResolvers();
        pending.set(id, wait);
        emit({ type: 'tool', request: { id, name, args } });
        return wait.promise;
      },
    },
  };
}

function nativeBinding(root, state, profile, threadKey) {
  const bindingDir = join(state, 'threads');
  mkdirSync(bindingDir, { recursive: true, mode: 0o700 });
  const bindingFile = join(
    bindingDir,
    digest(
      JSON.stringify([
        profile.projectId,
        profile.operatorId,
        profile.runnerId,
        profile.method,
        profile.credentialRef,
        threadKey,
      ])
    ) + '.json'
  );
  const original = existsSync(bindingFile)
    ? bindingFile
    : join(root, '.issues', 'factory-device', 'threads', basename(bindingFile));
  const binding = existsSync(original) ? readJson(original) : {};
  return {
    binding,
    retain(changes) {
      Object.assign(binding, changes);
      writeJson(bindingFile, binding);
    },
  };
}

async function startDeviceTurn(root, directory, entry, controls, create) {
  const { task, connection: profile, id } = entry.saved.assignment;
  checkAssignment(task, profile);
  const checkout = deviceWorktree(root, directory, id, task.base);
  const forwardUsage = (usage) => {
    entry.saved.turnUsage = usage;
  };
  return withDiagnosticContext(root, { forwardUsage }, () =>
    task.discussion ? runDiscussion(checkout, entry, controls) : runNativeTurn(root, checkout, entry, controls, create)
  );
}
function checkAssignment(task, profile) {
  requireThat(
    profile.machine === 'local' && ['chatgpt', 'apiKey'].includes(profile.method),
    'Invalid local execution profile.'
  );
  requireThat(['workspace-write', 'read-only'].includes(task.sandbox), 'Unsupported device sandbox.');
  if (task.work) {
    try {
      execFileSync('pnpm', ['--version'], { env: cleanEnvironment(), stdio: 'ignore' });
    } catch {
      throw Error('Install pnpm on the paired computer before starting Work.');
    }
  }
}
async function runNativeTurn(root, checkout, entry, controls, create) {
  const { task, connection: profile, id } = entry.saved.assignment;
  const writable = task.sandbox === 'workspace-write';
  const { binding, retain } = nativeBinding(root, entry.state, profile, task.threadKey);
  const pendingCommands = new Set();
  const conn = create({
    root,
    profile,
    model: task.settings.model,
    codexPolicy: task.codexPolicy,
    experimentalApi: true,
    onEvent(message) {
      trackDeviceCommand(pendingCommands, message);
      if (message.method === 'item/agentMessage/delta')
        entry.emit({ type: 'delta', text: redactValue(String(message.params.delta)) });
      if (message.method === 'ui/approval') {
        const request = conn.requests.get(String(message.params.requestId));
        if (request) entry.emit({ type: 'approval', request: redactValue(request) });
      }
    },
  });
  controls.connection = conn;
  conn.requireTurnAdmission = () => requireLiveLease(entry, controls);
  try {
    await conn.ready();
    const skills = await resolveDeviceSkills(conn, checkout, task.skills);
    const thread = await attachIssueChat(
      conn,
      checkout,
      binding,
      retain,
      task.sandbox,
      task.instructions,
      controls.tools
    );
    controls.thread = thread;
    requireLiveLease(entry, controls);
    const output = await conn.turn(
      thread,
      checkout,
      task.prompt,
      task.outputSchema,
      [...portableDeviceInputs(task.inputs), ...skillInputs(skills)],
      task.settings,
      {
        clientId: task.attemptId,
        accepted(receipt) {
          entry.emit({ type: 'accepted', threadId: thread, turnId: receipt.turnId });
        },
      }
    );
    requireThat(
      !pendingCommands.size,
      'Reconcile pending commands on the original paired runner before accepting Work.'
    );
    const contribution = collectDeviceContribution(checkout, id, task.base, output, writable, task.outputSchema);
    entry.emit({ type: 'terminal', status: 'completed', output: redactValue(output), contribution });
  } finally {
    conn.close();
  }
}

async function interrupt(controls, entry) {
  if (!controls.stop) {
    controls.stop = true;
    if (controls.thread) await controls.connection.interrupt(controls.thread);
    entry.emit({ type: 'interruptAck' });
  }
}
function applyAnswer(controls, id, response) {
  const wait = controls.pending.get(id);
  if (!wait) {
    if (controls.connection?.requests.has(id)) controls.connection.answer(id, controls.thread, response);
    return;
  }
  controls.pending.delete(id);
  if (response.error) wait.reject(Error(response.error));
  else wait.resolve(response.result);
}
async function feedback(controls, reply, entry) {
  if (reply.stop) {
    controls.interruption ??= interrupt(controls, entry);
    await controls.interruption;
  }
  for (const [id, response] of Object.entries(reply.answers)) applyAnswer(controls, id, response);
}

function startOrRecover(options, directory, entry, controls, resumed) {
  const { saved, emit } = entry;
  if (!resumed) {
    void startDeviceTurn(options.root, directory, entry, controls, options.create ?? createIssueChatConnection).catch(
      (error) => recordDeviceFailure(entry, controls, error)
    );
  } else if (!saved.events.some((event) => event.type === 'terminal')) {
    emit({
      type: 'terminal',
      status: 'uncertain',
      error: 'Device process restarted during an active turn. Reconcile its native thread before retrying.',
    });
  }
}
async function serveAssignment(options, directory, assignment) {
  const path = join(directory, 'journal.json');
  const resumed = existsSync(path);
  const entry = journal(path, assignment, options.device);
  entry.state = options.state;
  const controls = toolBridge(entry.saved.assignment.task, entry.emit);
  startOrRecover(options, directory, entry, controls, resumed);
  try {
    while (!options.signal?.aborted) {
      if (await exchangeJournal(options, entry, controls)) return;
      await delay(500);
    }
  } finally {
    controls.stop = true;
    controls.connection?.close();
  }
}

async function exchangeJournal(options, entry, controls) {
  const { saved } = entry;
  const active = saved.assignment;
  const reconcile = Date.now() >= active.expiresAt;
  const events = nextEventBatch(saved, reconcile);
  const renewalId = renewalRequest(entry, reconcile);
  let reply;
  try {
    reply = await options.request('exchange', { id: active.id, lease: active.lease, reconcile, renewalId, events });
  } catch (error) {
    if (fatalDeviceError(error, reconcile)) throw error;
    return false;
  }
  Object.assign(active, { lease: reply.lease, expiresAt: reply.expiresAt });
  delete saved.renewalId;
  saved.acknowledged = reply.acknowledged;
  entry.save();
  if (!reply.terminal) await feedback(controls, reply, entry);
  return reply.terminal;
}
export async function runDeviceAttempts(options) {
  const { root, device, request, signal = {} } = options;
  const legacy = join(root, '.issues', 'factory-device');
  const { state = legacy } = options;
  const parent = join(state, 'assignments', digest(device.runnerId));
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const pollId = randomUUID();
  while (!signal.aborted) {
    const assignment = await nextAssignment(request, pollId);
    if (Object.keys(assignment).length) {
      const directory = assignmentDirectory(parent, assignment, device, legacy);
      await serveAssignment({ ...options, state }, directory, assignment);
    } else await delay(1000);
  }
}

const discussions = new Map();
async function runDiscussion(checkout, entry, controls) {
  const { task, connection: profile } = entry.saved.assignment;
  const key = digest(JSON.stringify([profile, task.threadKey]));
  let state = discussions.get(key);
  if (!state) state = await openDeviceDiscussion(checkout, key, entry, controls);
  clearTimeout(state.timer);
  state.tools = controls.tools;
  let completed = false;
  controls.connection = {
    close: () => {
      if (!completed) state.session.close();
    },
    interrupt: () => state.session.close(),
  };
  controls.thread = task.threadKey;
  try {
    requireThat(
      !controls.stop && Date.now() < entry.saved.assignment.expiresAt,
      'Device lease expired before discussion.'
    );
    const skills = task.skills.map((name) => localProjectSkill(checkout, name));
    const output = await state.session.ask(task.prompt, skills, task.outputSchema);
    completed = true;
    entry.emit({
      type: 'terminal',
      status: 'completed',
      output: redactValue(output),
      contribution: { head: task.base, files: {} },
    });
  } finally {
    state.timer = setTimeout(() => state.session.close(), 300000);
    state.timer.unref();
  }
}

async function nextAssignment(request, pollId) {
  try {
    return await request('exchange', { pollId });
  } catch (error) {
    if (error.status && error.status < 500) throw error;
    return {};
  }
}
function assignmentDirectory(parent, assignment, device, legacy) {
  const id = assignment.id ?? assignment.resume;
  requireThat(/^[a-f0-9]{64}$/.test(id), 'Invalid device assignment.');
  const directory = join(parent, id);
  if (assignment.resume) {
    const previous = join(legacy, 'assignments', digest(device.runnerId), id);
    const original = [directory, previous].find((path) => existsSync(join(path, 'journal.json')));
    requireThat(original, 'Recover the original runner journal before admitting another turn.');
    return original;
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

async function resolveDeviceSkills(connection, checkout, names = []) {
  if (!names.length) return [];
  return selectedSkills(await listAvailableSkills(connection, checkout), names);
}
function nextEventBatch(saved, reconcile) {
  if (reconcile) return [];
  const events = saved.events.slice(saved.acknowledged, saved.acknowledged + 64);
  return Buffer.byteLength(JSON.stringify(events)) > 48 * 1024 * 1024 ? events.slice(0, 1) : events;
}
function fatalDeviceError(error, reconcile) {
  return error.status === 403 || (error.status === 400 && reconcile);
}

function requireLiveLease(entry, controls) {
  requireThat(
    !controls.stop && Date.now() < entry.saved.assignment.expiresAt,
    'The device lease expired before this turn started.'
  );
}

function activePid(pid) {
  if (!Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function openDeviceDiscussion(checkout, key, entry, controls) {
  const { task, connection: profile } = entry.saved.assignment;
  const { discussion } = task;
  requireThat(discussion.round === 1, 'The original temporary device discussion ended.');
  const create = discussion.suppliedText ? createTextDiscussionRuntime : createDiscussionRuntime;
  const state = { tools: controls.tools };
  const tools = controls.tools && {
    definitions: controls.tools.definitions,
    invoke: (...args) => state.tools.invoke(...args),
  };
  const session = create(() => discussions.delete(key), {
    root: checkout,
    profile,
    deviceNative: true,
    model: task.settings.model,
    codexPolicy: task.codexPolicy,
    tools,
  });
  state.session = session;
  controls.connection = { close: () => session.close(), interrupt: () => session.close() };
  discussions.set(key, state);
  await session.begin(discussion.context, task.instructions);
  return state;
}
export function localProjectSkill(checkout, name) {
  requireThat(/^[a-zA-Z0-9_-]{1,100}$/.test(name), 'Choose an installed project skill by name.');
  const roots = ['.agents/skills', 'user/skills', 'factory/system/skills'];
  const selected = roots.map((dir) => join(checkout, dir, name, 'SKILL.md')).find(existsSync);
  requireThat(selected, 'The selected skill is unavailable in the paired checkout.');
  const path = realpathSync(selected);
  requireThat(
    !relative(realpathSync(checkout), path).split(sep).includes('..'),
    'The selected skill is outside the paired checkout.'
  );
  return { name, path, sha256: digest(readFileSync(path)) };
}

function renewalRequest(entry, reconcile) {
  if (!reconcile) return;
  if (!entry.saved.renewalId) {
    entry.saved.renewalId = randomUUID();
    entry.save();
  }
  return entry.saved.renewalId;
}

async function recordDeviceFailure(entry, controls, error) {
  await controls.interruption?.catch(() => {});
  const accepted = entry.saved.events.some((event) => event.type === 'accepted');
  const status = error.terminalStatus ?? (accepted ? 'uncertain' : 'failed');
  entry.emit({
    type: 'terminal',
    status: status === 'completed' ? 'failed' : status,
    providerStatus: error.terminalStatus,
    partialText: redactValue(error.partialText),
    error: redactValue(error.message),
  });
}

function trackDeviceCommand(pending, { method, params = {} }) {
  const { item = {} } = params;
  if (item.type !== 'commandExecution') return;
  if (method === 'item/started') pending.add(item.id);
  if (method === 'item/completed') settleCommand(pending, item);
}
function settleCommand(pending, item) {
  if (['completed', 'failed', 'declined'].includes(item.status)) pending.delete(item.id);
  else pending.add(item.id);
}
