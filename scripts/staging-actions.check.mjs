import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const aws = `#!/bin/sh
echo "$*" >> "$LOG"
case "$1 $2" in
  "ecs describe-services") echo td ;;
  "ecs describe-task-definition")
    case "$*" in
      *"--output json"*) echo '{"taskDefinition":{"containerDefinitions":[{"environment":[{"name":"FACTORY_ENABLED","value":"1"}]}]}}' ;;
      *) echo "$FACTORY" ;;
    esac ;;
  "dynamodb list-tables") echo timey-staging-factory-rollout ;;
  "ecs list-tasks") echo "$TASK" ;;
  "ecs describe-tasks") echo '{"tasks":[{"taskArn":"example","taskDefinitionArn":"td","lastStatus":"RUNNING"}]}' ;;
  "ecs execute-command") echo "$DRAIN" ;;
  "dynamodb put-item"|"dynamodb delete-item"|"ecs update-service") echo '{}' ;;
  *) exit 2 ;;
esac
`;

function simulate(t, script, scenario) {
  const root = mkdtempSync(join(tmpdir(), 'staging-actions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, path] of Object.entries({ bash: '/bin/bash', dirname: '/usr/bin/dirname', node: process.execPath }))
    symlinkSync(path, join(root, name));
  writeFileSync(join(root, 'aws'), aws, { mode: 0o755 });
  const log = join(root, 'calls');
  const result = spawnSync(script, {
    env: {
      PATH: root,
      LOG: log,
      FACTORY: scenario === 'plain' ? '0' : '1',
      TASK: scenario === 'parked' ? 'None' : 'example',
      DRAIN: scenario === 'busy' ? 'busy' : 'drained example',
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, scenario === 'busy' ? 1 : 0, result.stderr);
  const calls = readFileSync(log, 'utf8').trim();
  assert.doesNotMatch(calls, /rds|production/);
  t.diagnostic(calls);
  return calls;
}

for (const [direction, desired] of [
  ['down', 0],
  ['up', 1],
]) {
  const name = 'Staging ' + direction;
  const id = 'staging-' + direction;
  const workflow = parse(readFileSync(`.github/workflows/${id}.yml`, 'utf8'));
  const job = workflow.jobs[id];
  const script = job.steps.at(-1).run;
  test(name + ' allows only manual staging dispatch', () => {
    assert.equal(workflow.name, name);
    assert.deepEqual(workflow.on, { workflow_dispatch: {} });
    assert.deepEqual(workflow.concurrency, { group: 'staging-ops', 'cancel-in-progress': false });
    assert.equal(job.environment, 'staging');
    assert.equal(job.permissions['id-token'], 'write');
    const credentials = job.steps.find((step) => step.uses?.startsWith('aws-actions/configure-aws-credentials@'));
    assert.equal(credentials.with['role-to-assume'], '${{ secrets.AWS_ROLE_ARN_DEPLOY }}');
    assert.equal(credentials.with['aws-region'], 'eu-central-1');
    assert.equal(script, `./scripts/${id}.sh`);
    assert.equal(spawnSync('bash', ['-n', '-c', job.steps.find((step) => step.run).run]).status, 0);
  });

  for (const scenario of ['plain', 'running', 'busy', ...(desired ? ['parked'] : [])]) {
    test(`${name} (${scenario}) requests ${scenario === 'busy' ? 'no change' : desired + ' tasks'}`, (t) => {
      const calls = simulate(t, script, scenario);
      if (scenario !== 'plain') {
        assert.match(calls, /dynamodb put-item .*--table-name timey-staging-factory-rollout .*\necs list-tasks/);
        assert.match(calls, /\ndynamodb delete-item .*--table-name timey-staging-factory-rollout .*$/);
      }
      if (scenario === 'busy') {
        assert.match(calls, /factory-drain\.mjs .*\n.*factory-drain\.mjs --cancel/);
        return assert.doesNotMatch(calls, /update-service/);
      }
      if (scenario === 'running') assert.match(calls, /factory-drain\.mjs[^]*ecs list-tasks[^]*ecs update-service/);
      else assert.doesNotMatch(calls, /execute-command/);
      const updates = calls.match(/^ecs update-service .*$/gm);
      assert.equal(updates?.length, 1);
      assert.match(updates[0], /--cluster timey-staging-cluster --service timey-staging-service /);
      assert.match(updates[0], /--region eu-central-1\b/);
      assert.equal(updates[0].split('--desired-count ')[1].split(' ')[0], String(desired));
    });
  }
}
