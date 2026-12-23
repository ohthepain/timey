import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { CodexConnection } from './factory-ui/codex.mjs';
import { createPlanStore } from './factory-ui/chatgpt-plan-store.mjs';
import { codexCredentialRef, runtimeAuthentication } from './factory-ui/codex-authentication.mjs';
import { checkCodexProjectConnection } from './factory-ui/codex-connection-check.mjs';
import { readCodexQuota } from './factory-ui/codex-quota.mjs';

const cli = String.raw`
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
import {join} from 'node:path';
const send=value=>console.log(JSON.stringify(value));
const args=process.argv.slice(2);
const token=process.env.ACCESS_TOKEN;
if(token!=='test-plan-token' || process.env.FACTORY_OPENAI_API_KEY || process.env.FACTORY_CHATGPT_PLAN_SECRET)process.exit(2);
if(!args.includes('model_provider="openai_chatgpt_plan"') || !args.includes('model_providers.openai_chatgpt_plan.supports_websockets=false') || !args.includes('shell_environment_policy.exclude=["ACCESS_TOKEN"]') || args.join(' ').includes(token))process.exit(3);
const log=method=>appendFileSync(join(process.env.HOME,'log'),method+'\n');
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);
 if(method.startsWith('account/') || line.includes(token))process.exit(4);
 if(method==='initialize' && params.clientInfo.name!=='timey_factory')process.exit(5);
 log(method);
 if(!id)return;
 const thread={id:'original',status:{type:'idle'},ephemeral:params.ephemeral};
 if(method==='thread/resume' && params.threadId!==thread.id)process.exit(6);
 if(method==='model/list')return send({id,result:{data:[{model:'fixture'}]}});
 send({id,result:{thread,turn:{id:'turn'}}});
 if(method==='turn/start'){
   send({method:'item/completed',params:{threadId:thread.id,item:{id:'answer',type:'agentMessage',text:'FACTORY_CONNECTION_OK'}}});
   send({method:'turn/completed',params:{threadId:thread.id,turn:{id:'turn',status:'completed'}}});
 }
});
`;

async function setup(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'plan-runtime-')));
  const root = join(base, 'project');
  mkdirSync(root);
  writeFileSync(join(base, 'codex'), '#!' + process.execPath + '\n' + cli, { mode: 0o700 });
  const env = {
    HOME: base,
    PATH: base + ':' + process.env.PATH,
    FACTORY_OPENAI_API_KEY: 'unused-key',
    FACTORY_HOSTED: '1',
    FACTORY_PUBLIC_ORIGIN: 'https://factory.example.org',
    FACTORY_WORKSPACE: root,
    FACTORY_CHATGPT_PLAN_HOME: join(base, 'private'),
    FACTORY_CHATGPT_PLAN_SECRET: 'ab'.repeat(32),
    FACTORY_OPERATOR_SUBJECTS: 'operator',
  };
  const saved = Object.keys(env).map((key) => [key, process.env[key]]);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of saved)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(base, { recursive: true, force: true });
  });
  const profile = {
    machine: 'remote',
    method: 'chatgpt',
    runnerId: 'remote',
    operatorId: 'operator',
    projectId: readStoreConfig(root, { persistIdentity: true }).projectId,
  };
  const store = createPlanStore({
    createAuthorization: () => ({ url: 'fixture', attempt: {} }),
    finishAuthorization: async () => ({
      clientId: 'oaiapp_fixture',
      subject: 'subject',
      accessToken: 'test-plan-token',
      refreshToken: 'unused',
      scopes: ['chatgpt.tokens.use.direct'],
      expiresAt: Date.now() + 3600000,
    }),
    revokeAuthorization: async () => true,
  });
  const action = (action) => store.planAction(root, profile, 'browser', { action, receipt: 'test' });
  await action('plan-start');
  await action('plan-finish');
  profile.credentialRef = codexCredentialRef(root, profile);
  return { root, profile, action, log: () => readFileSync(join(base, 'log'), 'utf8').trim().split('\n') };
}

test('Remote ChatGPT tests the selected Responses provider without native account RPC or key fallback', async (t) => {
  const { root, profile, action } = await setup(t);
  assert.equal((await checkCodexProjectConnection(root, profile)).ready, true);
  assert.equal((await readCodexQuota({ root, profile })).status, 'unavailable');
  const auth = await runtimeAuthentication(root, profile);
  assert.ok(auth.args.includes('agents.enabled=false'), 'Subscription sharing rejects agent_message items');
  assert.doesNotMatch(JSON.stringify(auth), /test-plan-token/);
  await action('plan-disconnect');
  assert.throws(() => auth.verify(), /connection changed/);
  await assert.rejects(runtimeAuthentication(root, profile), /unavailable or has changed/);
});

test('a cached plan process renews between turns and resumes only the original thread', async (t) => {
  const { root, profile, log } = await setup(t);
  const connection = new CodexConnection({ root, profile, model: 'fixture' });
  connection.selectedAuthentication = () => runtimeAuthentication(root, profile);
  try {
    await connection.ready();
    assert.throws(
      () => connection.call('thread/start', { config: { shell_environment_policy: { exclude: [] } } }),
      /cannot override/
    );
    const { thread } = await connection.call('thread/start', { cwd: root, sandbox: 'read-only' });
    const turn = () => connection.turn(thread.id, root, 'ping');
    assert.equal(await turn(), 'FACTORY_CONNECTION_OK');
    connection.authentication.expiresAt = Date.now();
    assert.equal(await turn(), 'FACTORY_CONNECTION_OK');
    assert.deepEqual(
      log().filter((method) => ['initialize', 'thread/start', 'thread/resume', 'turn/start'].includes(method)),
      ['initialize', 'thread/start', 'turn/start', 'initialize', 'thread/resume', 'turn/start']
    );
  } finally {
    connection.close();
  }
});
