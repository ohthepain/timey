import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { closeCodexMetadata, CodexAccountConnection } from './factory-ui/codex-account.mjs';
import { codexRunnerSettings } from './factory-ui/codex-runner-settings.mjs';
import { runnerLogin } from './factory-ui/codex-runner-login.mjs';
import { checkCodexRunnerVersion } from './factory-ui/codex-runner-capabilities.mjs';
import { readCodexQuota } from './factory-ui/codex-quota.mjs';
import { codexProfileHome } from './factory-ui/codex-profile-home.mjs';
import { codexApiAuthentication } from './factory-ui/codex-authentication.mjs';
import { guardCodexProfileWork } from './factory-ui/codex-profile-policy.mjs';
import { initializeProviderConfig, providerConfigPath } from './factory-ui/provider-config.mjs';

const cli = `
import {mkdirSync,writeFileSync,readFileSync,appendFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
const log = record => appendFileSync(join(process.env.HOME,'native.jsonl'),JSON.stringify(record)+'\\n');
const args = process.argv.slice(2);
log({spawn:true});
if(args.includes('--version')) {console.log('codex-cli 0.167.1');process.exit(0);}
if(args.includes('generate-json-schema')) {
  const dir=args.at(-1),v2=join(dir,'v2');
  mkdirSync(v2);
  const methods=['account/read','account/login/start','account/login/cancel','model/list','account/rateLimits/read','thread/start','thread/resume','turn/start','turn/interrupt'];
  writeFileSync(join(dir,'ClientRequest.json'),JSON.stringify({oneOf:methods.map(method=>({properties:{method:{enum:[method]}}}))}));
  writeFileSync(join(v2,'LoginAccountParams.json'),JSON.stringify({oneOf:[{properties:{type:{enum:['apiKey','chatgpt','chatgptDeviceCode']}}}]}));
  writeFileSync(join(v2,'ThreadStartParams.json'),JSON.stringify({properties:{environments:{},runtimeWorkspaceRoots:{},selectedCapabilityRoots:{},dynamicTools:{}}}));
  process.exit(0);
}
if(process.env.FACTORY_OPENAI_API_KEY || process.env.OPENAI_API_KEY) process.exit(2);
let key=false;
const send=message=>console.log(JSON.stringify(message));
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);
 if(!id)return;
 let result={};
 const auth=join(process.env.CODEX_HOME,'auth.json');
 if(method==='account/login/start'){
   if(params.type==='apiKey') {if(!args.includes('cli_auth_credentials_store="ephemeral"') || params.apiKey!=='fixture-key')return send({id,error:{message:'failure fixture-key'}});key=true;result={type:'apiKey'};}
   else {
    result=params.type==='chatgptDeviceCode' ? {type:params.type,loginId:'device-login',verificationUrl:'https://auth.openai.com/codex/device',userCode:'TEST-CODE'} : {type:'chatgpt',loginId:'fixture-login',authUrl:'https://auth.openai.com/authorize'};
    writeFileSync(auth,JSON.stringify({type:'chatgpt',email:'alice@example.invalid'}));
    setTimeout(()=>send({method:'account/login/completed',params:{loginId:'unrelated',success:true}}),3);
    setTimeout(()=>send({method:'account/login/completed',params:{loginId:result.loginId,success:!existsSync(join(process.env.HOME,'expire')),error:'code expired'}}),80);
   }
 } else if(method==='account/read'){
   result={account:key?{type:'apiKey'}:JSON.parse(readFileSync(auth))};
 } else if(method==='thread/start'){
   if(params.cwd!==process.cwd() || !params.ephemeral || params.sandbox!=='read-only' || params.approvalPolicy!=='never')process.exit(3);
   if(!Array.isArray(params.environments)||params.environments.length)process.exit(4);
   result={thread:{id:'probe',ephemeral:true}};
 } else if(method==='turn/start'){
   send({method:'item/completed',params:{threadId:'probe',item:{type:'agentMessage',text:'FACTORY_CONNECTION_OK'}}});
   send({method:'turn/completed',params:{threadId:'probe',turn:{status:'completed'}}});
   log({tested:key?'apiKey':'chatgpt'});
 }
 send({id,result});
});
`;
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'factory-profile-check-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const command = join(bin, 'codex');
  writeFileSync(command, '#!' + process.execPath + '\n' + cli, { mode: 0o700 });
  const old = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    CODEX_HOME: process.env.CODEX_HOME,
    FACTORY_PUBLIC_ORIGIN: process.env.FACTORY_PUBLIC_ORIGIN,
  };
  process.env.HOME = root;
  process.env.CODEX_HOME = join(root, 'existing-codex');
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, 'auth.json'), 'unrelated saved login');
  process.env.PATH = bin + ':' + old.PATH;
  delete process.env.FACTORY_PUBLIC_ORIGIN;
  t.after(() => {
    closeCodexMetadata(root, profile);
    for (const [name, value] of Object.entries(old))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(root, { recursive: true, force: true });
  });
  const profile = { operatorId: 'operator-a', runnerId: 'runner-a', projectId: 'project-a', method: 'chatgpt' };
  const records = () => readFileSync(join(root, 'native.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const key = (value) => writeFileSync(join(root, '.env'), 'FACTORY_OPENAI_API_KEY=' + value + '\n');
  return { root, command, profile, records, key };
}
test('only the paired owner can complete the pending sign-in and warm metadata reuses its native process', async (t) => {
  const { root, profile, records, key } = fixture(t);
  const other = { ...profile, operatorId: 'operator-b' };
  for (const placeholder of ['', '  ', 'replace-me', '<YOUR_KEY>']) {
    key(placeholder);
    assert.equal((await codexRunnerSettings(root, profile)).keyStatus, 'Missing');
  }
  key('fixture-key');
  const login = await codexRunnerSettings(root, profile, 'login');
  await assert.rejects(codexRunnerSettings(root, other, 'login-status', login.loginId), /another connection/);
  let completion;
  for (let n = 0; n < 200; n++) {
    completion = await codexRunnerSettings(root, profile, 'login-status', login.loginId);
    if (completion.status !== 'pending') break;
    await delay(10);
  }
  assert.equal(completion.status, 'completed');
  const status = await codexRunnerSettings(root, profile);
  assert.equal(status.chatgpt.status, 'signed-in');
  assert.match(status.chatgpt.identity, /^a•••@/);
  const count = records().filter((record) => record.spawn).length;
  assert.deepEqual(await codexRunnerSettings(root, profile), status);
  const quota = await readCodexQuota({
    root,
    profile: { ...profile, credentialRef: status.credentials.chatgpt },
    force: true,
  });
  assert.equal(quota.status, 'available');
  assert.equal(records().filter((record) => record.spawn).length, count);
  assert.equal((await codexRunnerSettings(root, other)).chatgpt.status, 'sign-in');
  const [chat, apiKey] = await Promise.all(
    ['chatgpt', 'apiKey'].map((method) => codexRunnerSettings(root, { ...profile, method }, 'test'))
  );
  assert.ok(chat.ready && apiKey.ready);
  assert.deepEqual(
    records()
      .flatMap((record) => record.tested || [])
      .sort(),
    ['apiKey', 'chatgpt']
  );
  assert.doesNotMatch(JSON.stringify([chat, apiKey, status, records()]), /fixture-key|alice@example/);
  const selected = { ...profile, credentialRef: status.credentials.chatgpt };
  const retainedThread = join(codexProfileHome(root, selected), 'original-thread');
  writeFileSync(retainedThread, 'original conversation');
  const stale = codexApiAuthentication(root, selected);
  const next = await codexRunnerSettings(root, profile, 'login');
  for (
    let n = 0;
    n < 200 && (await codexRunnerSettings(root, profile, 'login-status', next.loginId)).status === 'pending';
    n++
  )
    await delay(10);
  const renewed = await codexRunnerSettings(root, profile);
  assert.equal(renewed.credentials.chatgpt, status.credentials.chatgpt);
  assert.notEqual(renewed.credentialVersions.chatgpt, status.credentialVersions.chatgpt);
  assert.equal(readFileSync(retainedThread, 'utf8'), 'original conversation');
  await assert.rejects(
    stale.verify(() => assert.fail('stale session called native account metadata')),
    /changed/
  );
  writeFileSync(join(codexProfileHome(root, selected), 'auth.json'), JSON.stringify({ type: 'apiKey' }));
  const mismatch = new CodexAccountConnection(root, selected);
  try {
    await assert.rejects(mismatch.ready(), /different account type/);
  } finally {
    mismatch.close();
  }
  assert.equal((await codexRunnerSettings(root, profile)).chatgpt.status, 'expired');
  const keyProfile = { ...profile, method: 'apiKey', credentialRef: status.credentials.apiKey };
  const legacy = { ...keyProfile, machine: 'remote', legacyThreadHome: true };
  const legacyAuth = codexApiAuthentication(root, legacy);
  assert.equal(legacyAuth.home, process.env.CODEX_HOME);
  const nativeLegacy = new CodexAccountConnection(root, legacy);
  try {
    await nativeLegacy.ready();
    assert.deepEqual((await nativeLegacy.call('account/read', {})).account, { type: 'apiKey' });
  } finally {
    nativeLegacy.close();
  }
  assert.equal(readFileSync(join(process.env.CODEX_HOME, 'auth.json'), 'utf8'), 'unrelated saved login');
  key('rotated-invalid-key');
  assert.throws(() => codexApiAuthentication(root, keyProfile), /changed/);
  const failed = await codexRunnerSettings(root, { ...profile, method: 'apiKey' }, 'test');
  assert.equal(failed.ready, false);
  assert.ok(Date.parse(failed.checkedAt));
  assert.doesNotMatch(JSON.stringify(failed), /fixture-key|rotated-invalid-key/);
});

test('operator cancellation preserves a missing login and an incompatible upgrade blocks both methods', async (t) => {
  const { root, profile, command } = fixture(t);
  const login = await codexRunnerSettings(root, profile, 'login');
  assert.equal((await codexRunnerSettings(root, profile, 'cancel-login', login.loginId)).status, 'cancelled');
  await delay(100);
  assert.equal((await codexRunnerSettings(root, profile)).chatgpt.status, 'sign-in');
  assert.equal((await codexRunnerSettings(root, { ...profile, machine: 'remote' })).chatgpt.status, 'disabled');
  writeFileSync(command, '#!/bin/sh\necho unsupported\n', { mode: 0o700 });
  await assert.rejects(checkCodexRunnerVersion(), /upgrade Codex CLI/);
  for (const method of ['apiKey', 'chatgpt'])
    await assert.rejects(codexRunnerSettings(root, { ...profile, method }, 'test'), /upgrade Codex CLI/);
});

test('allowance exhaustion stops other users of that account and leaves unrelated accounts running', async (t) => {
  const { root } = fixture(t);
  const { providers } = initializeProviderConfig(root);
  providers.codex.active = true;
  providers.codex.enabled = ['codex-fixture'];
  writeFileSync(providerConfigPath(root), JSON.stringify(providers));
  function connection(email, usedPercent) {
    return {
      authentication: { verify: async () => ({ type: 'chatgpt', email }) },
      call: async (method) => {
        if (method === 'model/list') return { data: [{ id: 'codex-fixture' }] };
        assert.equal(method, 'account/rateLimits/read');
        return { rateLimits: { limitId: 'codex', primary: { usedPercent } } };
      },
    };
  }
  const stricter = connection('strict@example.invalid', 25);
  stricter.codexPolicy = { ...providers.codex, enabled: [] };
  await assert.rejects(
    guardCodexProfileWork(root, 'codex-fixture', () => {}, stricter),
    /project disabled/
  );
  const stopped = [];
  const watches = [];
  t.after(() => watches.forEach((w) => w.close()));
  for (const email of ['shared@example.invalid', 'other@example.invalid']) {
    watches.push(await guardCodexProfileWork(root, 'codex-fixture', () => stopped.push(email), connection(email, 25)));
  }
  await assert.rejects(
    guardCodexProfileWork(root, 'codex-fixture', () => {}, connection('shared@example.invalid', 100)),
    /exhausted/
  );
  assert.deepEqual(stopped, ['shared@example.invalid']);
  assert.throws(() => watches[0].assert(), /exhausted/);
  watches[1].assert();
});

test('device sign-in returns the one-time challenge only at start, and cancellation permits a fresh challenge', async (t) => {
  const { root, profile } = fixture(t);
  const other = { ...profile, operatorId: 'operator-b' };
  const invoke = (owner, action, id) => runnerLogin(root, owner, action, id, 'chatgptDeviceCode');
  const first = await invoke(profile, 'login');
  assert.equal(first.verificationUrl, 'https://auth.openai.com/codex/device');
  assert.equal(first.userCode, 'TEST-CODE');
  await assert.rejects(invoke(other, 'login-status', first.loginId), /another connection/);
  assert.deepEqual(await invoke(profile, 'login-status', first.loginId), { status: 'pending' });
  assert.deepEqual(await invoke(profile, 'cancel-login', first.loginId), { status: 'cancelled' });
  writeFileSync(join(root, 'expire'), '');
  const expired = await invoke(profile, 'login');
  for (let n = 0; n < 200 && (await invoke(profile, 'login-status', expired.loginId)).status === 'pending'; n++)
    await delay(10);
  assert.deepEqual(await invoke(profile, 'login-status', expired.loginId), { status: 'expired' });
  rmSync(join(root, 'expire'));
  const retry = await invoke(profile, 'login');
  let result;
  for (let n = 0; n < 200; n++) {
    result = await invoke(profile, 'login-status', retry.loginId);
    if (result.status !== 'pending') break;
    await delay(10);
  }
  assert.deepEqual(result, { status: 'completed' });
  const settings = await codexRunnerSettings(root, profile);
  try {
    assert.equal(settings.chatgpt.identity, 'a•••@example.invalid');
    assert.doesNotMatch(JSON.stringify(settings), /TEST-CODE|device-login/);
  } finally {
    closeCodexMetadata(root, profile);
  }
});
