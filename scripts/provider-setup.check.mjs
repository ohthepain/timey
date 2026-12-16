import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { refreshProvider, setupProvider, installProvider, runProviderAction } from './factory-ui/provider-setup.mjs';
import { initializeProviderConfig, providerNames, saveProviderEnabled } from './factory-ui/provider-config.mjs';
import { CodexConnection } from './factory-ui/codex.mjs';
import { readCodexQuota } from './factory-ui/codex-quota.mjs';
import { modelAvailability, providerModelChoices, saveProviderSettings } from './factory-ui/provider-runtime.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'timey-provider-setup-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  symlinkSync('/usr/bin/git', join(bin, 'git'));
  const oldPath = process.env.PATH;
  const oldHome = process.env.HOME;
  process.env.HOME = root;
  process.env.PATH = bin;
  t.after(() => {
    process.env.PATH = oldPath;
    process.env.HOME = oldHome;
    rmSync(root, { recursive: true, force: true });
  });
  const log = join(root, 'requests.jsonl');
  const source = `#!${process.execPath}
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const log=${JSON.stringify(log)};
const name=process.argv[1].split('/').pop();
const args=process.argv.slice(2);
if (name === 'agy' && args[0] !== '--version' && (args.join(' ') !== 'acp --sandbox' || process.env.GEMINI_API_KEY !== 'fixture-neon-key'))
  throw Error('Antigravity must receive its own ACP flags and the scoped Gemini key.');
if (process.env.FACTORY_TEST_EXPECT_PROVIDER_KEYS === '1' && args[0] !== '--version') {
  const names = { openai: 'OPENAI_API_KEY', claude: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY' };
  const expected = names[name];
  for (const key of Object.values(names)) {
    if (process.env[key] !== (key === expected ? 'fixture-key-for-' + name : undefined))
      throw Error('Native provider key scope is incorrect.');
  }
  if (name === 'codex' && !args.includes('cli_auth_credentials_store="ephemeral"'))
    throw Error('Codex did not opt into ephemeral authentication.');
  if (process.env.FACTORY_GITHUB_APP_PRIVATE_KEY || process.env.FACTORY_OPENAI_API_KEY)
    throw Error('Factory credentials reached a provider process.');
}
if(args[0]==='--version') { console.log('native-fixture 1'); process.exit(0); }
if(args[0]==='auth') { console.log(JSON.stringify({loggedIn:true,email:'fixture@example.invalid',authMethod:'claudeai'})); process.exit(0); }
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line), method=m.method||m.request?.subtype;
 appendFileSync(log,JSON.stringify({name,method})+'\\n');
 if(!m.id && !m.request_id) return;
 let result;
 if(method==='initialize') result=name==='claude'?{models:[{value:'claude-sonnet-test',displayName:'Claude Sonnet Test'}]}:{agentCapabilities:{loadSession:true}};
 else if(method==='account/login/start' && m.params.type==='chatgpt') {
   if(args.join(' ')!=='app-server --listen stdio://') throw Error('Expected default CLI home.');
   result={type:'chatgpt',loginId:'native-id',authUrl:'https://auth.openai.com/fixture'};
 }
 else if(method==='account/login/cancel') result={};
 else if(method==='account/login/start') {
   if (name!=='codex' || m.params.apiKey!=='fixture-key-for-codex') throw Error('Wrong Codex key.');
   result={type:'apiKey'};
 }
 else if(method==='account/read') result={account:{type:args.includes('cli_auth_credentials_store="ephemeral"')?'apiKey':'chatgpt',email:'fixture@example.invalid'}};
 else if(method==='model/list') result={data:[{id:'codex-test',model:'codex-test',displayName:'Codex Test'}],nextCursor:null};
 else if(method==='thread/start') {
   if (!m.params.ephemeral || m.params.sandbox!=='read-only' || m.params.approvalPolicy!=='never')
     throw Error('A connection check must open an ephemeral read-only thread.');
   result={thread:{id:'probe-thread',ephemeral:true}};
 }
 else if(method==='turn/start') {
   const threadId=m.params.threadId;
   const status=process.env.FACTORY_TEST_FAIL_CONNECTION_CHECK==='1'?'failed':'completed';
   console.log(JSON.stringify({method:'item/completed',params:{threadId,item:{type:'agentMessage',text:'FACTORY_CONNECTION_OK'}}}));
   console.log(JSON.stringify({method:'turn/completed',params:{threadId,turn:{status}}}));
   result={turn:{status}};
 }
 else if(method==='account/rateLimits/read') result={rateLimits:{limitId:'codex',primary:{usedPercent:20,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600}}};
 else if(method==='session/new') result={sessionId:'12345678-1234-1234-1234-123456789abc',models:{availableModels:name==='agy'?
   [{modelId:'gemini-4-neon-high',name:'Gemini 4 Neon (High)'}]:[{modelId:'gemini-pro-test',name:'Gemini Pro Test'}]}};
 else { process.exitCode=1; throw Error('Unexpected model or auth operation: '+method); }
 console.log(JSON.stringify(name==='claude'?{type:'control_response',response:{subtype:'success',request_id:m.request_id,response:result}}:{jsonrpc:'2.0',id:m.id,result}));
});
`;
  for (const name of ['codex', 'claude', 'gemini']) writeFileSync(join(bin, name), source, { mode: 0o700 });
  let config = initializeProviderConfig(root);
  for (const provider of Object.keys(providerNames))
    config = saveProviderEnabled(root, { provider, active: true, revision: config.revision });
  return { root, log, source };
}

test('the project key check requires a completed model turn even when ordinary Codex work uses sign-in', async (t) => {
  const { root, log } = fixture(t);
  const check = () => runProviderAction(root, { provider: 'codex', action: 'check-project-connection' });
  await assert.rejects(check, /Set FACTORY_OPENAI_API_KEY/);
  writeFileSync(join(root, '.env'), 'FACTORY_OPENAI_API_KEY=fixture-key-for-codex\n');
  const config = initializeProviderConfig(root);
  config.providers.codex.useProjectApiKey = false;
  saveProviderSettings(root, config);
  assert.match((await check()).message, /completed a test turn with the project API key/);
  assert.deepEqual(
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).method),
    ['initialize', 'initialized', 'account/login/start', 'thread/start', 'turn/start']
  );
  const flag = 'FACTORY_TEST_FAIL_CONNECTION_CHECK';
  const previous = process.env[flag];
  process.env[flag] = '1';
  try {
    await assert.rejects(check, /did not complete the API-key connection check/);
  } finally {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
  }
});

test('Antigravity discovery makes Neon selectable alongside Gemini CLI or on its own', async (t) => {
  const { root, log, source } = fixture(t);
  writeFileSync(join(root, 'bin/agy'), source, { mode: 0o700 });
  writeFileSync(join(root, '.env'), 'FACTORY_GEMINI_API_KEY=fixture-neon-key\n');
  const result = await refreshProvider(root, 'google');
  const google = result.providers.find(({ id }) => id === 'google');
  const neon = 'google:antigravity/gemini-4-neon-high';
  assert.equal(google.ready, true);
  assert.deepEqual(
    google.models.map(({ id }) => id),
    ['google:gemini-pro-test', neon]
  );
  const config = initializeProviderConfig(root);
  config.providers.google.enabled = [neon];
  config.providers.google.allowUnmonitored = true;
  saveProviderSettings(root, config);
  assert.deepEqual(
    providerModelChoices(root).map(({ value }) => value),
    [neon]
  );
  rmSync(join(root, 'bin/gemini'));
  assert.equal((await setupProvider(root, 'google')).ready, true);
  assert.deepEqual(
    providerModelChoices(root).map(({ value }) => value),
    [neon]
  );
  const requests = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    requests.filter(({ name }) => name === 'agy').map(({ method }) => method),
    ['initialize', 'session/new', 'initialize', 'session/new']
  );
});

test('Antigravity test and install leave Google model discovery intact', async (t) => {
  const { root, source } = fixture(t);
  const google = (await refreshProvider(root, 'google')).providers.find(({ id }) => id === 'google');
  const testCli = () => runProviderAction(root, { provider: 'google', action: 'test-antigravity' });
  const missing = await testCli();
  assert.equal(missing.setup.step, 'install');
  const installCommand =
    process.platform === 'win32'
      ? 'irm https://antigravity.google/cli/install.ps1 | iex'
      : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
  assert.equal(missing.setup.command, installCommand);
  const launched = [];
  const install = () => installProvider(root, 'antigravity', { openTerminal: async (value) => launched.push(value) });
  const installation = await install();
  assert.equal(installation.setup.step, process.platform === 'darwin' ? 'installing' : 'install');
  assert.deepEqual(launched, process.platform === 'darwin' ? [installCommand] : []);
  const path = join(root, '.local/bin');
  mkdirSync(path, { recursive: true });
  const cli = join(path, 'agy');
  writeFileSync(cli, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  assert.equal((await testCli()).setup.step, 'error');
  assert.equal((await install()).setup.step, 'error');
  writeFileSync(cli, source, { mode: 0o700 });
  assert.equal((await testCli()).setup.step, 'ready');
  assert.equal((await install()).setup.step, 'ready');
  assert.deepEqual(launched, process.platform === 'darwin' ? [installCommand] : []);
  const saved = saveProviderSettings(root, initializeProviderConfig(root)).providers.find(({ id }) => id === 'google');
  assert.equal(saved.antigravitySetup.step, 'ready');
  assert.deepEqual(saved, { ...google, antigravitySetup: saved.antigravitySetup });
  assert.throws(
    () => runProviderAction(root, { provider: 'anthropic', action: 'install-antigravity' }),
    /supported provider action/
  );
});

test('native discovery lists new model identities without sending a prompt or initiating sign-in', async (t) => {
  const { root, log } = fixture(t);
  for (const id of ['codex', 'anthropic', 'google']) {
    const result = await refreshProvider(root, id);
    const provider = result.providers.find((entry) => entry.id === id);
    assert.equal(provider.ready, true, provider.message);
    const advertised = provider.models.find((entry) => entry.id.includes('test'));
    assert.ok(advertised);
    assert.equal(advertised.enabled, false);
  }
  const requests = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(requests.some((entry) => entry.method === 'account/rateLimits/read'));
  assert.ok(requests.every((entry) => !/prompt|turn|authenticate|login/.test(entry.method)));
});
test('missing native installation returns a guide and sends no model request', async (t) => {
  const { root } = fixture(t);
  rmSync(join(root, 'bin/claude'));
  const result = await setupProvider(root, 'anthropic');
  assert.equal(result.setup.step, 'install');
  assert.equal(result.setup.command, 'curl -fsSL https://claude.ai/install.sh | bash');
  assert.match(result.message, /Claude Code/);
  const saved = await refreshProvider(root, 'anthropic');
  assert.equal(saved.providers.find((provider) => provider.id === 'anthropic').setup.command, result.setup.command);
  assert.match(result.guide, /^https:\/\/code.claude.com/);
  await assert.rejects(setupProvider(root, 'other'), /supported provider/);
});

test('Setup reuses an existing native sign-in without opening a terminal or sending a model prompt', async (t) => {
  const { root, log } = fixture(t);
  const result = await setupProvider(root, 'google');
  assert.equal(result.ready, true);
  assert.match(result.message, /Provider authentication confirmed/);
  const requests = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(requests.every((entry) => !/prompt|turn|authenticate|login/.test(entry.method)));
});

test('a CLI that exists but fails to start is not reported as missing', async (t) => {
  const { root } = fixture(t);
  writeFileSync(join(root, 'bin/claude'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const result = await setupProvider(root, 'anthropic');
  assert.equal(result.setup.step, 'error');
  assert.match(result.message, /found.*could not start/);
  assert.match(result.setup.checkCommand, /claude --version/);
});

test('Google missing CLI gives the npm command and explains a missing npm prerequisite', async (t) => {
  const { root } = fixture(t);
  rmSync(join(root, 'bin/gemini'));
  const result = await setupProvider(root, 'google');
  assert.equal(result.setup.step, 'install');
  assert.equal(result.setup.command, 'npm install -g @google/gemini-cli');
  assert.match(result.setup.prerequisite, /Node.js 22.*npm/);
  assert.equal(result.setup.canInstall, false);
});
for (const [id, executable, command] of [
  ['anthropic', 'claude', 'curl -fsSL https://claude.ai/install.sh | bash'],
  ['google', 'gemini', 'npm install -g @google/gemini-cli'],
])
  test(`${id} installation launches only its fixed recipe after explicit Install`, async (t) => {
    const { root } = fixture(t);
    rmSync(join(root, 'bin/' + executable));
    writeFileSync(join(root, 'bin/npm'), '#!/bin/sh\nprintf "10.0.0\\n"\n', { mode: 0o700 });
    const launched = [];
    const result = await installProvider(root, id, { openTerminal: async (value) => launched.push(value) });
    if (process.platform === 'darwin') {
      assert.deepEqual(launched, [command]);
      assert.equal(result.setup.step, 'installing');
      assert.match(result.message, /Installation opened in Terminal/);
    } else assert.deepEqual(launched, []);
    await assert.rejects(installProvider(root, 'untrusted'), /supported provider/);
  });
test('a terminal launch failure retains manual install instructions', async (t) => {
  const { root } = fixture(t);
  rmSync(join(root, 'bin/claude'));
  const result = await installProvider(root, 'anthropic', {
    openTerminal: async () => {
      throw Error('Denied');
    },
  });
  assert.equal(result.setup.step, 'install');
  if (process.platform === 'darwin') assert.match(result.message, /Could not open Terminal/);
  assert.equal(result.setup.command, 'curl -fsSL https://claude.ai/install.sh | bash');
});
test('native installation locations work before Factory is restarted', async (t) => {
  const { root } = fixture(t);
  mkdirSync(join(root, '.local/bin'), { recursive: true });
  const source = readFileSync(join(root, 'bin/claude'));
  rmSync(join(root, 'bin/claude'));
  writeFileSync(join(root, '.local/bin/claude'), source, { mode: 0o700 });
  const result = await setupProvider(root, 'anthropic');
  assert.equal(result.ready, true);
});

test('provider discovery passes only the selected project API key to the native provider', async (t) => {
  const { root } = fixture(t);
  const old = process.env.FACTORY_TEST_EXPECT_PROVIDER_KEYS;
  process.env.FACTORY_TEST_EXPECT_PROVIDER_KEYS = '1';
  t.after(() => {
    if (old === undefined) delete process.env.FACTORY_TEST_EXPECT_PROVIDER_KEYS;
    else process.env.FACTORY_TEST_EXPECT_PROVIDER_KEYS = old;
  });
  writeFileSync(
    join(root, '.env'),
    [
      'FACTORY_OPENAI_API_KEY=fixture-key-for-codex',
      'FACTORY_ANTHROPIC_API_KEY=fixture-key-for-claude',
      'FACTORY_GEMINI_API_KEY=fixture-key-for-gemini',
      'FACTORY_GITHUB_APP_PRIVATE_KEY=unrelated-fixture-key',
    ].join('\n')
  );
  for (const id of Object.keys(providerNames)) {
    const result = await refreshProvider(root, id);
    const provider = result.providers.find((entry) => entry.id === id);
    assert.equal(provider.ready, true, provider.message);
    assert.equal(provider.environmentVariables[0].present, true);
    assert.doesNotMatch(JSON.stringify(provider), /fixture-key/);
  }
});

test('OpenAI settings switch the quota account and new Codex connections without removing the key', async (t) => {
  const { root, log } = fixture(t);
  const env = 'FACTORY_OPENAI_API_KEY=fixture-key-for-codex\n';
  writeFileSync(join(root, '.env'), env);
  const original = new CodexConnection({ root });
  t.after(() => original.close());
  await original.ready();
  await refreshProvider(root, 'codex');
  assert.equal((await readCodexQuota({ root })).status, 'api-key');

  const config = initializeProviderConfig(root);
  config.providers.codex.enabled = ['codex-test'];
  config.providers.codex.useProjectApiKey = false;
  const saved = saveProviderSettings(root, config).providers.find(({ id }) => id === 'codex');
  assert.equal(saved.useProjectApiKey, false);
  assert.equal(saved.environmentVariables[0].present, true);
  assert.equal(readFileSync(join(root, '.env'), 'utf8'), env);

  const before = readFileSync(log, 'utf8').length;
  assert.equal((await readCodexQuota({ root })).status, 'available');
  await refreshProvider(root, 'codex');
  assert.equal(modelAvailability(root, 'codex-test').remaining, 80);
  await assert.rejects(
    original.turn('old-thread', root, 'A request after switching sign-in', undefined, [], { model: 'codex-test' }),
    /Restart Factory to reconnect Codex/
  );
  const reconnected = new CodexConnection({ root });
  t.after(() => reconnected.close());
  await reconnected.ready();
  const after = readFileSync(log, 'utf8').slice(before);
  assert.match(after, /account\/rateLimits\/read/);
  assert.doesNotMatch(after, /account\/login\/start|turn\/start/);

  const useKeyAgain = initializeProviderConfig(root);
  useKeyAgain.providers.codex.useProjectApiKey = true;
  saveProviderSettings(root, useKeyAgain);
  assert.equal(modelAvailability(root, 'codex-test').status, 'unknown');
  assert.equal((await readCodexQuota({ root })).status, 'api-key');
});

test('guide checks the CLI independently and launches only the fixed login commands', async (t) => {
  const { root } = fixture(t);
  const launched = [];
  const openTerminal = async (command) => launched.push(command);
  for (const provider of ['codex', 'anthropic', 'google']) {
    const check = await runProviderAction(root, { provider, action: 'check-cli' });
    assert.equal(check.installed, true);
    if (provider === 'codex') continue;
    await runProviderAction(root, { provider, action: 'login', command: 'untrusted' }, { openTerminal });
  }
  assert.deepEqual(launched, ['claude auth login', 'gemini']);
  assert.throws(
    () => runProviderAction(root, { provider: 'codex', action: 'login' }, { hosted: true, openTerminal }),
    /execution machine/
  );
  rmSync(join(root, 'bin/codex'));
  const missing = await runProviderAction(root, { provider: 'codex', action: 'login' }, { openTerminal });
  assert.equal(missing.installed, false);
  assert.equal(missing.setup.command, 'npm install -g @openai/codex');
  assert.equal(launched.length, 2);
});
test('guide key tests use only the selected project credential and never expose responses or follow redirects', async (t) => {
  const { root } = fixture(t);
  const { checkProviderKey } = await import('./factory-ui/provider-key-check.mjs');
  await assert.rejects(checkProviderKey(root, 'codex'), /FACTORY_OPENAI_API_KEY/);
  writeFileSync(
    join(root, '.env'),
    'FACTORY_OPENAI_API_KEY=secret1\nFACTORY_ANTHROPIC_API_KEY=secret2\nFACTORY_GEMINI_API_KEY=secret3\n'
  );
  for (const [id, host, header, expected] of [
    ['codex', 'api.openai.com', 'Authorization', 'Bearer secret1'],
    ['anthropic', 'api.anthropic.com', 'x-api-key', 'secret2'],
    ['google', 'generativelanguage.googleapis.com', 'x-goog-api-key', 'secret3'],
  ]) {
    const result = await checkProviderKey(root, id, async (url, options) => {
      assert.equal(new URL(url).hostname, host);
      assert.equal(options.headers[header], expected);
      assert.equal(options.redirect, 'error');
      assert.equal(options.body, undefined);
      assert.doesNotMatch(url, /secret/);
      return Response.json({ [id === 'google' ? 'models' : 'data']: [] });
    });
    assert.match(result.message, /accepted/);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
    await assert.rejects(
      checkProviderKey(root, id, async () => new Response('secret', { status: 401 })),
      (e) => e.message.includes('denied') && !e.message.includes('secret')
    );
    await assert.rejects(
      checkProviderKey(root, id, async () => {
        throw Error('secret');
      }),
      (e) => !e.message.includes('secret')
    );
  }
});

test('local ChatGPT sign-in shares one browser challenge and requires the matching handle', async (t) => {
  const { root, log } = fixture(t);
  const run = (action, loginId) =>
    runProviderAction(root, { provider: 'codex', action, loginId }, { openTerminal: assert.fail });
  const [first, second] = await Promise.all([run('login'), run('login')]);
  assert.equal(first.authUrl, 'https://auth.openai.com/fixture');
  assert.ok(first.loginId);
  assert.notEqual(first.loginId, 'native-id');
  assert.deepEqual(second, first);
  assert.equal((await run('login-status', first.loginId)).status, 'pending');
  for (const action of ['login-status', 'cancel-login']) {
    await assert.rejects(async () => run(action, 'wrong'), /expired/);
    assert.throws(
      () => runProviderAction(root, { provider: 'codex', action, loginId: first.loginId }, { hosted: true }),
      /execution machine/
    );
  }
  assert.equal((await run('cancel-login', first.loginId)).status, 'cancelled');
  assert.equal((await run('login-status', first.loginId)).status, 'cancelled');
  assert.equal(readFileSync(log, 'utf8').match(/account\/login\/start/g).length, 1);
});

test('local ChatGPT login handles early completion and rejects untrusted URLs', async (t) => {
  const { root, source } = fixture(t);
  const run = (action, loginId) =>
    runProviderAction(root, { provider: 'codex', action, loginId }, { openTerminal: assert.fail });
  const bin = join(root, 'bin/codex');
  writeFileSync(bin, source.replace('https://auth.openai.com/fixture', 'https://example.invalid/secret'));
  await assert.rejects(run('login'), /could not start browser sign-in/);
  writeFileSync(
    bin,
    source.replace(
      "result={type:'chatgpt',loginId:",
      "console.log(JSON.stringify({method:'account/login/completed',params:{loginId:'native-id',success:true}})); result={type:'chatgpt',loginId:"
    )
  );
  const { loginId } = await run('login');
  assert.equal((await run('login-status', loginId)).status, 'completed');
});

test('local ChatGPT sign-in honours completion while Codex acknowledges cancellation', async (t) => {
  const { root, source } = fixture(t);
  const run = (action, loginId) =>
    runProviderAction(root, { provider: 'codex', action, loginId }, { openTerminal: assert.fail });
  for (const success of [false, true]) {
    writeFileSync(
      join(root, 'bin/codex'),
      source.replace(
        "if(method==='account/login/cancel') result={};",
        `if(method==='account/login/cancel') {
      console.log(JSON.stringify({method:'account/login/completed',params:{loginId:m.params.loginId,success:${success}}}));
      result={};
    }`
      )
    );
    const { loginId } = await run('login');
    assert.equal((await run('cancel-login', loginId)).status, success ? 'completed' : 'cancelled');
  }
});
