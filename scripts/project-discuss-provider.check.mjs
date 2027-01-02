import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalNotes } from './factory-ui/local-notes.mjs';
import { CodexConnection } from './factory-ui/codex.mjs';
import { desktopThreadWriter } from './factory-ui/codex-thread-writer.mjs';
import { createProjectDiscussProvider } from './factory-ui/project-discuss-provider.mjs';
import { applyMarkdownEdit } from './factory-ui/markdown-draft-edit.mjs';

function fixture(t, hook = async () => {}, { useProjectTools = false, ...providerOptions } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'timey-discuss-provider-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skill = (name, restricted = false) => {
    const directory = join(root, 'skills', name);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'SKILL.md');
    writeFileSync(
      path,
      `---\nname: ${name}\ndescription: Test ${name}\n${restricted ? 'disable-model-invocation: true\n' : ''}---\n\nTest instructions.\n`
    );
    return { name, path, enabled: true };
  };
  const skills = [skill('grilling'), skill('grill-with-docs', true)];
  const calls = [];
  const sent = [];
  const connection = {
    turns: new Map(),
    requests: new Map(),
    approvalReviewers: new Map(),
    ready: async () => {},
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'skills/list') return { data: [{ skills }] };
      if (method === 'thread/start') return { thread: { id: 'thread' } };
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: this.status || 'idle' } } };
      if (method === 'thread/resume' && this.status === 'notLoaded') this.status = this.resumedStatus ?? 'idle';
      return {};
    },
    async turn(threadId, cwd, prompt, schema, inputs, settings, receipt) {
      calls.push({ method: 'provider/turn', params: { threadId, cwd, prompt, schema, inputs, settings } });
      this.turns.set(threadId, { started: Promise.resolve({ turn: { id: 'turn' } }) });
      receipt.accepted({ turnId: 'turn' });
      const output = await hook(connection);
      this.turns.delete(threadId);
      return output ?? 'Here is the answer.\n\n```timey-suggestion\nShow me the changes.\n```';
    },
    send(value) {
      sent.push(value);
    },
    answer: CodexConnection.prototype.answer,
    close() {},
  };
  const session = { id: 'chat', messages: [] };
  const message = {
    id: 'message',
    text: 'Read this project.',
    settings: { model: 'model', effort: 'high', clarificationSkill: 'grilling', skills: [] },
    attachments: [],
  };
  const events = [];
  const controller = new AbortController();
  const retained = [];
  const tools = {
    definitions: [{ type: 'function', name: 'known', description: 'Known', inputSchema: { type: 'object' } }],
    async invoke(name, input) {
      assert.equal(name, 'known');
      return { input };
    },
  };
  const provider = createProjectDiscussProvider(
    { root },
    { connection, ...providerOptions, ...(useProjectTools ? {} : { tools }) }
  );
  const context = {
    signal: controller.signal,
    event: (event) => events.push(event),
    retain: (patch) => {
      retained.push(patch);
      Object.assign(session, patch);
    },
  };
  return { root, provider, connection, session, message, context, controller, events, calls, sent, retained, tools };
}

void test('a new Discuss chat registers the server’s current issue tools on its first message', async (t) => {
  const f = fixture(t, undefined, { useProjectTools: true });
  await f.provider.turn(f.session, f.message, f.context);
  const { dynamicTools } = f.calls.find(({ method }) => method === 'thread/start').params;
  for (const name of ['issue_folder_create', 'issue_move_folder', 'issue_group_preview', 'issue_group_create'])
    assert.ok(
      dynamicTools.some((tool) => tool.name === name),
      name
    );
  assert.ok(dynamicTools.find(({ name }) => name === 'issue_create').inputSchema.properties.storageProfile);
});

void test('a retained Discuss thread can preview folder removal via the Codex MCP registry', async (t) => {
  const f = fixture(
    t,
    async () => {
      assert.deepEqual(await mcp.invoke('folder_remove_preview', { target: { folder: 'Test' } }), {
        name: 'Test',
        canDelete: true,
      });
    },
    {
      useProjectTools: true,
      flows: () => ({ previewFolderDeletion: ({ folder }) => ({ name: folder, canDelete: true }) }),
    }
  );
  f.session.threadId = 'thread';
  const mcp = f.provider.createCodexConnection().mcpTools();
  assert.deepEqual(
    mcp.definitions.map(({ name }) => name),
    ['folder_remove_preview', 'folder_remove']
  );
  assert.throws(() => mcp.invoke('folder_remove_preview', { target: { folder: 'Test' } }), /unavailable/);
  await f.provider.turn(f.session, f.message, f.context);
  assert.ok(f.calls.some(({ method }) => method === 'thread/resume'));
});

void test('an older Codex Project Discuss chat keeps its context when it gains the folder tool', async (t) => {
  const f = fixture(t, undefined, { useProjectTools: true });
  f.provider.injectedConnection = false;
  f.session.threadId = 'original-codex';
  f.connection.status = 'notLoaded';
  f.session.messages = [{ role: 'user', text: 'Keep release work together.' }];
  const message = { ...f.message, text: 'Create a folder named Release.' };
  await f.provider.turn(f.session, message, f.context);
  assert.deepEqual(f.calls.filter(({ method }) => method.startsWith('thread/')).slice(0, 3), [
    { method: 'thread/read', params: { threadId: 'original-codex', includeTurns: false } },
    { method: 'thread/resume', params: { threadId: 'original-codex', excludeTurns: true } },
    { method: 'thread/read', params: { threadId: 'original-codex', includeTurns: false } },
  ]);
  assert.equal(f.session.priorConversations[0].threadId, 'original-codex');
  const { prompt } = f.calls.find(({ method }) => method === 'provider/turn').params;
  assert.match(prompt, /Keep release work together/);
  assert.match(prompt, /Create a folder named Release/);
  const start = f.calls.find(({ method }) => method === 'thread/start');
  assert.ok(start.params.dynamicTools.some(({ name }) => name === 'issue_folder_create'));

  await f.provider.turn(f.session, f.message, f.context);
  const resumed = f.calls.findLast(({ method }) => method === 'thread/resume');
  assert.equal(resumed.params.threadId, f.session.threadId);
  assert.equal(f.calls.filter(({ method }) => method === 'thread/start').length, 1);
});

test('Night Run injects the built-in skill and only offers draft planning tools', async (t) => {
  const requests = [];
  const f = fixture(
    t,
    async (connection) => {
      const invoke = (tool, args) =>
        connection.toolHandler({
          threadId: 'thread',
          turnId: 'turn',
          callId: tool,
          tool,
          arguments: args,
        });
      const scope = await invoke('night_plan_scope', { folders: ['Second folder'] });
      assert.equal(scope.success, true);
      assert.match(scope.contentItems[0].text, /Second folder/);
      const proposal = await invoke('night_plan_propose', {
        groups: [],
        standalone: [],
        deferred: [],
        dependencies: [],
      });
      assert.equal(proposal.success, true);
      assert.match(proposal.contentItems[0].text, /proposal-id/);
      assert.equal((await invoke('issue_action', {})).success, false);
    },
    { useProjectTools: true }
  );
  f.session.ownership = { kind: 'night', runId: 'current-draft' };
  f.context.nightPlanScope = (input) => {
    requests.push(input);
    return { run: 'current-draft', folders: input?.folders ?? ['First folder'] };
  };
  f.context.nightPlanPropose = () => ({ id: 'proposal-id' });
  await f.provider.turn(f.session, f.message, f.context);
  const start = f.calls.find(({ method }) => method === 'thread/start').params;
  assert.equal(start.sandbox, 'read-only');
  assert.equal(start.approvalPolicy, 'never');
  assert.deepEqual(
    start.dynamicTools.map(({ name }) => name),
    ['night_plan_scope', 'night_plan_propose']
  );
  const turn = f.calls.find(({ method }) => method === 'provider/turn').params;
  assert.match(turn.prompt, /current-draft/);
  assert.match(turn.inputs[0].text, /Selected project skill: plan-night-run/);
  assert.deepEqual(requests, [undefined, { folders: ['Second folder'] }]);
});

test('project provider uses current folder, writable permission guards, conditional skills and same-turn suggestion', async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.calls, []);
  const result = await f.provider.turn(f.session, f.message, f.context);
  assert.deepEqual(result, { text: 'Here is the answer.', suggestion: 'Show me the changes.' });
  const start = f.calls.find(({ method }) => method === 'thread/start').params;
  assert.equal(start.cwd, f.root);
  assert.equal(start.sandbox, 'workspace-write');
  assert.equal(start.approvalPolicy, 'on-request');
  assert.equal(start.approvalsReviewer, 'auto_review');
  assert.deepEqual(start.dynamicTools, f.tools.definitions);
  assert.match(start.developerInstructions, /only when intent remains ambiguous/);
  assert.ok(!start.developerInstructions.includes('"name":"grill-with-docs"'));
  assert.deepEqual(f.calls.find(({ method }) => method === 'provider/turn').params.inputs, []);
  assert.equal(f.session.threadId, 'thread');
  assert.equal(f.session.turnId, 'turn');
  const skills = await f.provider.skills();
  assert.equal(skills.find(({ name }) => name === 'grill-with-docs').allowImplicitInvocation, false);
});

test('Markdown chat sees the selected draft and returns an editor change with a composer prediction', async (t) => {
  const f = fixture(
    t,
    async () =>
      'Reworded the draft.\n\n```timey-markdown-edit\n"# Revised"\n```\n\n```timey-suggestion\nReview the headings\n```'
  );
  f.session.ownership = { kind: 'markdown', path: 'user/example.md' };
  const draft = { text: '# Before', kind: 'skill', start: 0, end: 8, writable: true };
  const result = await f.provider.turn(f.session, { ...f.message, markdownDraft: draft }, f.context);
  const start = f.calls.find(({ method }) => method === 'thread/start').params;
  assert.equal(start.sandbox, 'read-only');
  assert.deepEqual(start.dynamicTools, []);
  const turn = f.calls.find(({ method }) => method === 'provider/turn').params;
  assert.match(turn.prompt, /SKILL\.md/);
  assert.ok(turn.prompt.includes(JSON.stringify(draft)));
  assert.deepEqual(result, {
    text: 'Reworded the draft.',
    markdownEdit: '# Revised',
    suggestion: 'Review the headings',
  });
  assert.equal(applyMarkdownEdit('# Before', draft, result.markdownEdit), '# Revised');
  assert.equal(applyMarkdownEdit('# Before\nUser notes', draft, result.markdownEdit), '# Revised\nUser notes');
  assert.equal(applyMarkdownEdit('# Author edit', draft, result.markdownEdit), null);
});

test('an explicit provider change retains the old conversation and supplies handoff context', async (t) => {
  const f = fixture(t);
  f.session.threadId = 'original-codex';
  f.session.messages = [{ role: 'user', text: 'Keep the existing public API.' }];
  f.provider.active = { ...f.context, session: f.session, message: f.message };
  await f.provider.selectAgent(f.session, { model: 'anthropic:sonnet' });
  assert.equal(f.session.threadId, null);
  assert.equal(f.session.priorConversations[0].threadId, 'original-codex');
  assert.match(f.provider.active.message.text, /Keep the existing public API/);
  assert.match(f.provider.active.message.text, /Full retained history/);
  assert.equal(f.provider.connection.selection.provider, 'anthropic');
  assert.equal(f.provider.connection.process, undefined, 'Choosing an agent alone starts no model turn.');
  f.provider.close();
});

test('handoff refuses an active original conversation and native skill discovery needs no Codex process', async (t) => {
  const f = fixture(t);
  const before = f.calls.length;
  await f.provider.skills('google:pro');
  assert.equal(f.calls.length, before);
  f.session.threadId = 'original-codex';
  f.connection.status = 'active';
  f.provider.active = { ...f.context, session: f.session, message: f.message };
  await assert.rejects(f.provider.selectAgent(f.session, { model: 'google:pro' }), /Stop or reconcile/);
  assert.equal(f.session.threadId, 'original-codex');
  assert.equal(f.session.priorConversations, undefined);
});

test('handoff keeps the original chat if resuming it reveals an active turn', async (t) => {
  const f = fixture(t);
  f.session.threadId = 'original-codex';
  f.connection.status = 'notLoaded';
  f.connection.resumedStatus = 'active';
  f.provider.active = { ...f.context, session: f.session, message: f.message };
  await assert.rejects(f.provider.selectAgent(f.session, { model: 'anthropic:sonnet' }), /Stop or reconcile/);
  assert.equal(f.session.threadId, 'original-codex');
  assert.equal(f.session.priorConversations, undefined);
  assert.deepEqual(
    f.calls.map(({ method }) => method),
    ['thread/read', 'thread/resume', 'thread/read']
  );
});

test('a prepared local note reaches the provider only with the later explicit prompt', async (t) => {
  const f = fixture(t);
  f.session.noteContext = { id: 'note', text: 'Keep this thought', issueId: '20261120-note' };
  assert.deepEqual(f.calls, []);
  await f.provider.turn(f.session, f.message, f.context);
  const prompt = f.calls.find(({ method }) => method === 'provider/turn').params.prompt;
  assert.match(prompt, /Keep this thought/);
  assert.match(prompt, /20261120-note/);
  assert.match(prompt, /Current request:\nRead this project\./);
});

test('explicit-only selections and retained images/files are actual native turn input', async (t) => {
  const f = fixture(t);
  const path = join(f.root, 'retained.txt');
  writeFileSync(path, 'Original attachment contents.');
  f.message.settings.skills = ['grill-with-docs'];
  f.message.settings.clarificationSkill = 'grill-with-docs';
  f.message.attachments = [
    { name: 'input.txt', mime: 'text/plain', path },
    { name: 'image.png', mime: 'image/png', path: '/retained/image.png' },
  ];
  await f.provider.turn(f.session, f.message, f.context);
  const input = f.calls.find(({ method }) => method === 'provider/turn').params.inputs;
  assert.equal(input[0].type, 'skill');
  assert.equal(input[0].name, 'grill-with-docs');
  assert.match(input[1].text, /Original attachment contents/);
  assert.deepEqual(input[2], { type: 'localImage', path: '/retained/image.png' });
});

test('project resume refuses uncertain startup or an active original native turn', async (t) => {
  const f = fixture(t);
  f.session.startup = { status: 'waiting' };
  await assert.rejects(() => f.provider.turn(f.session, f.message, f.context), /creation is uncertain/);
  f.session.threadId = 'thread';
  f.connection.status = 'active';
  await assert.rejects(() => f.provider.turn(f.session, f.message, f.context), /not confirmed idle/);
  assert.ok(!f.calls.some(({ method }) => method === 'provider/turn'));
});

test('Discuss waits for a desktop-held thread, then sends the saved prompt once on that thread', async (t) => {
  const f = fixture(t, undefined, {
    threadWriterOwner: async () => 'ChatGPT desktop app',
    threadWriterDelay: async () => {},
  });
  f.session.threadId = '01a2146c-da41-7d21-a874-231f31fa5422';
  const call = f.connection.call.bind(f.connection);
  let blocked = true;
  f.connection.call = async (method, params) => {
    if (method === 'thread/resume' && blocked) {
      blocked = false;
      throw Error('thread already has an active writer');
    }
    return call(method, params);
  };
  assert.equal((await f.provider.turn(f.session, f.message, f.context)).text, 'Here is the answer.');
  assert.ok(f.retained.some(({ threadLock }) => threadLock?.includes('ChatGPT desktop app')));
  assert.equal(f.session.threadLock, null);
  const turns = f.calls.filter(({ method }) => method === 'provider/turn');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.threadId, f.session.threadId);
});

test('stopping a Discuss lock wait leaves the original thread and sends no prompt', async (t) => {
  const f = fixture(t, undefined, {
    threadWriterOwner: async () => undefined,
    threadWriterDelay: async () => f.controller.abort(),
  });
  f.session.threadId = '01a2146c-da41-7d21-a874-231f31fa5422';
  const call = f.connection.call.bind(f.connection);
  f.connection.call = async (method, params) => {
    if (method === 'thread/resume') throw Error('thread already has an active writer');
    return call(method, params);
  };
  await assert.rejects(() => f.provider.turn(f.session, f.message, f.context), { name: 'AbortError' });
  assert.ok(f.retained.some(({ threadLock }) => threadLock?.includes('another Codex session')));
  assert.ok(!f.calls.some(({ method }) => ['thread/start', 'provider/turn'].includes(method)));
});

test('a persistent Discuss lock ends with a useful Retry message and no model turn', async (t) => {
  const f = fixture(t, undefined, {
    threadWriterOwner: async () => 'the ChatGPT desktop app',
    threadWriterDelay: async () => {},
  });
  f.session.threadId = '01a2146c-da41-7d21-a874-231f31fa5422';
  const call = f.connection.call.bind(f.connection);
  f.connection.call = async (method, params) => {
    if (method === 'thread/resume') throw Error('thread already has an active writer');
    return call(method, params);
  };
  await assert.rejects(() => f.provider.turn(f.session, f.message, f.context), /ChatGPT desktop app.*Retry/);
  assert.equal(f.session.threadLock, null);
  assert.ok(!f.calls.some(({ method }) => ['thread/start', 'provider/turn'].includes(method)));
});

test('a single desktop lock holder is named and ambiguous holders are left unidentified', async () => {
  const thread = '01a2146c-da41-7d21-a874-231f31fa5422';
  const lookup = (holders) =>
    desktopThreadWriter(thread, {
      platform: 'darwin',
      async execute(command, args) {
        if (command === '/usr/sbin/lsof') {
          assert.ok(args.at(-1).endsWith(`/thread-writer-locks/${thread}.lock`));
          return { stdout: holders };
        }
        assert.deepEqual(args, ['-ww', '-p', '84565', '-o', 'comm=']);
        return { stdout: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex\n' };
      },
    });
  assert.equal(await lookup('p84565\nf82\n'), 'the ChatGPT desktop app');
  assert.equal(await lookup('p84565\nf82\np94565\nf17\n'), undefined);
});

test('dynamic calls are bound to current thread and turn, retain receipts and never repeat a completed identity', async (t) => {
  let f;
  let executions = 0;
  f = fixture(t, async (connection) => {
    const request = {
      threadId: 'thread',
      turnId: 'turn',
      callId: 'call',
      namespace: null,
      tool: 'known',
      arguments: { value: 1 },
    };
    await assert.rejects(() => connection.toolHandler({ ...request, threadId: 'other' }), /does not belong/);
    await assert.rejects(() => connection.toolHandler({ ...request, turnId: 'other' }), /different turn/);
    const result = await connection.toolHandler(request);
    assert.equal(result.success, true);
    assert.deepEqual(await connection.toolHandler(request), result);
    await assert.rejects(() => connection.toolHandler({ ...request, arguments: { value: 2 } }), /different arguments/);
    f.session.toolReceipts['turn:uncertain'] = { fingerprint: 'unused', status: 'dispatching' };
  });
  f.tools.invoke = async () => {
    executions++;
    return { status: 'accepted' };
  };
  await f.provider.turn(f.session, f.message, f.context);
  assert.equal(executions, 1);
  assert.equal(f.session.toolReceipts['turn:call'].status, 'completed');
  assert.equal(f.events.filter(({ method }) => method === 'ui/projectTool').length, 2);
});

test('permissions expose actual offered choices and reject answers for other conversations', async (t) => {
  let f;
  f = fixture(t, async (connection) => {
    const request = {
      id: 7,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread', turnId: 'turn', command: 'pnpm test', availableDecisions: ['accept', 'decline'] },
    };
    connection.requests.set('7', request);
    connection.onEvent({ method: 'ui/approval', params: { requestId: '7', ...request.params } });
    assert.equal(f.events.at(-1).params.options[0].id, 'option:0');
    assert.throws(
      () => f.provider.answer({ id: 'other', threadId: 'thread' }, '7', { decision: 'option:0' }),
      /another project conversation/
    );
    f.provider.answer(f.session, '7', { decision: 'option:1' });
    assert.deepEqual(f.sent.at(-1), { id: 7, result: { decision: 'decline' } });
  });
  await f.provider.turn(f.session, f.message, f.context);
});

test('Codex experimental support is opt-in for project tools', () => {
  assert.equal(new CodexConnection().experimentalApi, false);
  assert.equal(new CodexConnection({ experimentalApi: true }).experimentalApi, true);
});

test('concurrent Stop signals interrupt the exact native turn only once', async (t) => {
  const f = fixture(t);
  f.session.threadId = 'thread';
  f.connection.turns.set('thread', { started: Promise.resolve({ turn: { id: 'turn' } }) });
  await Promise.all([f.provider.stop(f.session), f.provider.stop(f.session)]);
  assert.equal(f.calls.filter(({ method }) => method === 'turn/interrupt').length, 1);
});

test('No Grilling reaches the model without any installed clarification skills', async (t) => {
  const f = fixture(t);
  const call = f.connection.call.bind(f.connection);
  f.connection.call = (method, params) => (method === 'skills/list' ? { data: [] } : call(method, params));
  f.message.settings.clarificationSkill = 'none';
  await f.provider.turn(f.session, f.message, f.context);
  assert.ok(f.calls.some(({ method }) => method === 'provider/turn'));
  const start = f.calls.find(({ method }) => method === 'thread/start');
  assert.match(start.params.developerInstructions, /No Grilling: do not invoke/);
  assert.match(start.params.developerInstructions, /Factory does not provide a native Skill tool/);
  assert.doesNotMatch(start.params.developerInstructions, /Explicitly chosen clarification skill/);
});

test('missing selected clarification skill fails before starting a model turn', async (t) => {
  const f = fixture(t);
  f.message.settings.clarificationSkill = 'grill-me';
  await assert.rejects(f.provider.turn(f.session, f.message, f.context), /Choose No Grilling or set up skills/);
  assert.ok(!f.calls.some(({ method }) => method === 'thread/start'));
});

test('Issue Discuss sends the Issue chat prompt with the current request and flow status', async (t) => {
  const issue = { id: 'selected-issue', title: 'Selected issue', state: 'backlog' };
  const flow = {
    blocks: [
      {
        id: 'request',
        kind: 'request',
        label: 'Request',
        data: { wording: 'Preserve the original wording' },
        attempts: [],
      },
      { id: 'work', kind: 'work', label: 'Work', attempts: [{ status: 'blocked', summary: 'Waiting for review' }] },
    ],
  };
  const f = fixture(t, undefined, {
    flows: () => ({ selected: () => issue, read: () => flow }),
    useProjectTools: true,
  });
  mkdirSync(join(f.root, 'user'), { recursive: true });
  writeFileSync(
    join(f.root, 'user/factory-preferences.json'),
    JSON.stringify({ prompts: { issue: 'Configured Issue prompt' } })
  );
  f.session.ownership = { kind: 'issue', issueId: issue.id };
  f.message.reportContext = {
    kind: 'linked-reports',
    reports: [
      { reportId: 'first', content: 'First retained body' },
      { reportId: 'second', content: 'Second retained body' },
    ],
    unavailable: ['unavailable-report'],
  };
  await f.provider.turn(f.session, f.message, f.context);
  const started = f.calls.find(({ method }) => method === 'thread/start').params;
  assert.match(started.developerInstructions, /^Configured Issue prompt/);
  assert.equal(started.approvalPolicy, 'on-request');
  assert.ok(started.dynamicTools.some(({ name }) => name === 'issue_control'));
  assert.ok(started.dynamicTools.every(({ name }) => name !== 'issue_folder_create'));
  const { prompt } = f.calls.find(({ method }) => method === 'provider/turn').params;
  assert.match(prompt, /"id":"selected-issue"/);
  assert.match(prompt, /Preserve the original wording/);
  assert.match(prompt, /"status":"blocked","summary":"Waiting for review"/);
  assert.match(prompt, /First retained body/);
  assert.match(prompt, /Second retained body/);
  assert.match(prompt, /unavailable-report/);
});

test('Folder Chat supplies the selected folder path to the provider', async (t) => {
  const f = fixture(t);
  f.session.ownership = { kind: 'folder', path: 'user/Release' };
  await f.provider.turn(f.session, f.message, f.context);
  const { prompt } = f.calls.find(({ method }) => method === 'provider/turn').params;
  assert.match(prompt, /Current workspace context[^\n]+\n\{"folder":"user\/Release"\}/);
});

test('current chat capabilities filter actionable recommendations', async (t) => {
  const options = [
    { label: 'Trace the scroll reset', prompt: 'Trace the reset after the latest stream.' },
    { label: 'Use a private skill', prompt: 'Invoke the unavailable skill.', skill: 'grill-with-docs' },
    { label: 'Deploy this', prompt: 'Deploy this now.', tool: 'unknown' },
    { steps: ['delete'] },
    { catchUp: true },
    { label: 'TRACE THE SCROLL RESET', prompt: 'A repeated label.' },
    { label: 'Define a regression check', prompt: 'Define a regression check for the observed stream.' },
    { prototypePrompt: 'Build a prototype preserving the scroll position.' },
    { label: 'Repeated', prompt: 'Trace the reset after the latest stream.' },
    { label: 'Check mobile', prompt: 'Inspect the mobile layout.' },
    { label: 'Compare versions', prompt: 'Compare the latest versions.' },
  ];
  const output =
    'Here is the reply.\n\n```timey-recommendations\n' + JSON.stringify({ recommendations: options }) + '\n```';
  const f = fixture(t, async () => output);
  const reply = await f.provider.turn(f.session, f.message, f.context);
  assert.deepEqual(
    reply.recommendations.map(({ label }) => label),
    ['Trace the scroll reset', 'Catch up', 'Define a regression check', 'Prototype', 'Check mobile', 'Compare versions']
  );
  const turn = f.calls.find(({ method }) => method === 'provider/turn').params.prompt;
  assert.match(turn, /decisions already made/);
  assert.match(turn, /decreasing order of relevance/);
  assert.match(turn, /empty list when nothing remains/);
  assert.match(turn, /Available tools: \["known"\]/);
});

test('note suggestions use the current destinations and issue link without acting on them', async (t) => {
  const recommendations = [
    { steps: ['create'] },
    { steps: ['delete', 'next'] },
    { steps: ['create', 'delete'] },
    { steps: ['delete'] },
    { steps: ['prev'] },
  ];
  const f = fixture(
    t,
    async () => 'Ready.\n```timey-recommendations\n' + JSON.stringify({ recommendations }) + '\n```',
    { useProjectTools: true }
  );
  const notes = new LocalNotes(f.root);
  notes.action({ action: 'create', text: 'Restore Undo.' });
  const {
    notes: [note],
    basis,
  } = notes.view();
  f.session.noteContext = note;
  f.session.settings = f.message.settings;
  const run = async () => (await f.provider.turn(f.session, f.message, f.context)).recommendations;
  assert.deepEqual(await run(), [recommendations[0], recommendations[2], recommendations[3]]);
  assert.equal(notes.view().basis, basis);
  notes.link(note.id, 'other-issue', basis);
  assert.deepEqual(await run(), [recommendations[3]]);
});

test('local-note turns offer Prototype and Yes to all only from their dedicated suggestion fields', async (t) => {
  const prompt = 'Build a prototype of an Undo button above the archived issues list that restores the last issue.';
  let suggestions = { prototypePrompt: prompt, yesToAll: true };
  const f = fixture(
    t,
    async () =>
      'Should Undo restore the latest issue? Should it appear above the list?\n\n```timey-recommendations\n' +
      JSON.stringify({
        recommendations: [
          { prototypePrompt: suggestions.prototypePrompt },
          { yesToAll: suggestions.yesToAll },
          { label: 'Prototype', prompt: 'Prototype something different.' },
          { label: 'Yes to all', prompt: 'Approve every operation.' },
        ],
      }) +
      '\n```'
  );
  f.session.noteContext = { id: 'note', text: 'Add Undo to archived issues.' };
  const reply = await f.provider.turn(f.session, f.message, f.context);
  assert.deepEqual(
    reply.recommendations.map(({ label, prompt }) => ({ label, prompt })),
    [
      { label: 'Prototype', prompt },
      { label: 'Yes to all', prompt: 'Yes to all' },
    ]
  );
  assert.equal(reply.text, 'Should Undo restore the latest issue? Should it appear above the list?');
  const turn = f.calls.find(({ method }) => method === 'provider/turn').params.prompt;
  assert.match(turn, /Local note context:.*\n.*Add Undo to archived issues/);
  assert.match(turn, /specific UI change clearly enough to prototype/);
  assert.match(turn, /at least two unresolved questions/);

  suggestions = { prototypePrompt: ' ', yesToAll: 'true' };
  assert.deepEqual((await f.provider.turn(f.session, f.message, f.context)).recommendations, []);
});

function missingProjectThread(t, probe = 'thread not loaded: old-thread') {
  const f = fixture(t);
  const hosted = process.env.FACTORY_HOSTED;
  process.env.FACTORY_HOSTED = '1';
  t.after(() => {
    if (hosted === undefined) delete process.env.FACTORY_HOSTED;
    else process.env.FACTORY_HOSTED = hosted;
  });
  Object.assign(f.session, {
    threadId: 'old-thread',
    startup: { status: 'ready', issueFolderTool: true },
    executionConnection: { machine: 'remote', method: 'apiKey' },
    activeMessageId: f.message.id,
    messages: [
      { role: 'assistant', text: 'Use the blue option.', status: 'completed' },
      { ...f.message, role: 'user', status: 'sent' },
      { role: 'assistant', replyTo: f.message.id, text: '', status: 'running' },
    ],
  });
  f.connection.profile = f.session.executionConnection;
  const call = f.connection.call.bind(f.connection);
  f.connection.call = async (method, params) => {
    if (method === 'thread/resume' && params.threadId === 'old-thread')
      throw Error('no rollout found for thread id old-thread');
    if (method === 'thread/read' && params.threadId === 'old-thread' && probe) throw Error(probe);
    return call(method, params);
  };
  return f;
}

test('reopened Project Chat keeps the original thread when its hosted rollout is missing', async (t) => {
  const f = missingProjectThread(t);
  f.session.reopenedAt = new Date().toISOString();
  await assert.rejects(f.provider.turn(f.session, f.message, f.context), /original agent thread is unavailable/);
  assert.equal(f.session.threadId, 'old-thread');
  assert.ok(!f.calls.some(({ method }) => ['thread/start', 'provider/turn'].includes(method)));
});

test('hosted Project Chat carries recent history into a replacement thread and sends the request once', async (t) => {
  const f = missingProjectThread(t);
  await f.provider.turn(f.session, f.message, f.context);
  assert.equal(f.session.priorConversations[0].threadId, 'old-thread');
  assert.equal(f.session.threadId, 'thread');
  const turns = f.calls.filter(({ method }) => method === 'provider/turn');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.threadId, 'thread');
  assert.match(turns[0].params.prompt, /Use the blue option/);
  assert.equal(turns[0].params.prompt.split(f.message.text).length, 2);
});

test('Project Chat keeps the original thread when a second lookup cannot confirm its absence', async (t) => {
  for (const probe of [null, 'thread not loaded: old-thread-other', 'timeout']) {
    const f = missingProjectThread(t, probe);
    await assert.rejects(f.provider.turn(f.session, f.message, f.context), /no rollout found/);
    assert.equal(f.session.threadId, 'old-thread');
    assert.ok(!f.calls.some(({ method }) => ['thread/start', 'provider/turn'].includes(method)));
  }
});

test('connected design uses read-only generation and returns only the requested design', async (t) => {
  let fields = { recommendations: [] };
  const f = fixture(t, async () => 'Reply\n```timey-recommendations\n' + JSON.stringify(fields) + '\n```');
  const message = { ...f.message, mode: 'Design', source: { page: '/', revision: 'test' } };
  const run = (text) => f.provider.turn(f.session, { ...message, text }, f.context);
  assert.equal((await run('Critique this layout')).design, undefined);
  fields.recommendations = [{ prototypePrompt: 'Try two layouts' }];
  const suggestions = await run('Suggest layouts');
  assert.equal(suggestions.design, undefined);
  assert.ok(suggestions.recommendations.some((item) => item.label === 'Prototype'));
  fields = { recommendations: [], design: { title: 'Make the transport compact', mode: 'functional' } };
  assert.deepEqual((await run('Make the transport compact')).design, fields.design);
  const start = f.calls.find((entry) => entry.method === 'thread/start');
  assert.equal(start.params.sandbox, 'read-only');
  assert.equal(start.params.approvalPolicy, 'never');
  assert.deepEqual(start.params.dynamicTools, []);
});

test('design skills resolve project overrides for implicit discovery and explicit turns', async (t) => {
  const f = fixture(t);
  const { readProjectPreferences, saveProjectPreferences } = await import('./factory-ui/project-preferences.mjs');
  const save = (designSkills) =>
    saveProjectPreferences(
      { root: f.root, ownServer() {} },
      { revision: readProjectPreferences(f.root).revision, designSkills }
    );
  const audit = {
    enabled: true,
    context: 'page',
    request: 'Evaluate {target}',
    instructions: 'Check navigation for drummers.',
  };
  save({ audit });
  const skills = await f.provider.skills();
  assert.equal(skills.filter((s) => s.name === 'audit').length, 1);
  f.message.settings.skills = ['audit'];
  await f.provider.turn(f.session, f.message, f.context);
  const turn = f.calls.find((c) => c.method === 'provider/turn');
  assert.match(turn.params.inputs[0].text, /Selected project skill: audit[\s\S]*Check navigation for drummers/);
  const start = f.calls.find((c) => c.method === 'thread/start');
  assert.match(JSON.stringify(start.params), /Check navigation for drummers/);
  save({ audit: { ...audit, enabled: false } });
  assert.ok(!(await f.provider.skills()).some((s) => s.name === 'audit'));
  save({});
  assert.match((await f.provider.skills()).find((s) => s.name === 'audit').content, /CRO specialist/);
});

function failedChat(t) {
  const f = fixture(t);
  Object.assign(f.session, { threadId: 'thread', turnId: 'failed-turn' });
  const last = { id: 'failed-turn', status: 'failed', error: { message: 'Provider refused the request' } };
  const thread = { id: 'thread', status: { type: 'systemError' }, turns: [last] };
  const call = f.connection.call.bind(f.connection);
  f.connection.status = 'systemError';
  f.connection.call = async (method, params) => {
    if (method === 'thread/read' && params.includeTurns) return { thread };
    return call(method, params);
  };
  return { ...f, thread, last, send: () => f.provider.turn(f.session, f.message, f.context) };
}

test('a follow-up resumes the exact failed Codex turn on its original thread', async (t) => {
  const f = failedChat(t);
  await f.send();
  assert.deepEqual(
    f.calls.filter((c) => c.method === 'provider/turn').map((c) => c.params.threadId),
    ['thread']
  );
});

test('uncertain or concurrent Codex work blocks recovery without submitting a prompt', async (t) => {
  for (const change of [
    (f) => delete f.session.turnId,
    (f) => (f.session.toolReceipts = { 'failed-turn:call': { status: 'dispatching' } }),
    (f) => (f.session.approvals = [{ requestId: 'open' }]),
    (f) => (f.message.retryOf = 'accepted'),
    (f) => (f.thread.id = 'other'),
    (f) => (f.last.id = 'different'),
    (f) => f.thread.turns.push({ id: 'new', status: 'completed' }),
    (f) => f.thread.turns.unshift({ id: 'busy', status: 'inProgress' }),
    (f) => (f.last.status = 'inProgress'),
    (f) => delete f.last.error,
    (f) => delete f.thread.turns,
    (f) => (f.thread.status.type = 'active'),
    (f) => (f.thread.status.type = 'notLoaded'),
    (f) => f.connection.requests.set('pending', { params: { threadId: 'thread' } }),
    (f) => f.connection.turns.set('thread', {}),
  ]) {
    const f = failedChat(t);
    change(f);
    await assert.rejects(f.send, /check|wait|stop|review|refresh/i, String(change));
    assert.ok(!f.calls.some((c) => c.method === 'provider/turn'), String(change));
    assert.equal(f.session.threadId, 'thread');
  }
});
