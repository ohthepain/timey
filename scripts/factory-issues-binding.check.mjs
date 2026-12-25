import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { githubIssuesClient } from './factory-ui/github-issues-client.mjs';

const read = (name) => readFileSync(new URL('../terraform/' + name + '.tf', import.meta.url), 'utf8');
const factory = read('factory');
const issues = 'FACTORY_GITHUB_ISSUES_TOKEN';
const openai = 'FACTORY_OPENAI_API_KEY';
const prefix = 'arn:aws:ssm:eu-central-1:123456789012:parameter/timey/staging/';

function fixture() {
  const parameters = [
    ...(factory + read('parameters')).matchAll(/resource "aws_ssm_parameter" "(\w+)" {([^}]*?name\s*=\s*"[^"]+")/g),
  ];
  const arns = parameters.map(([, id, body]) => {
    const parameter = body.match(/name\s*=\s*"([^"]+)"/)[1];
    const entry = '{ arn = "arn:aws:ssm:eu-central-1:123456789012:parameter' + parameter + '" }';
    return id + ' = ' + (body.includes('count') ? '[' + entry + ']' : entry);
  });
  const shared = read('shared');
  const ecs = read('ecs');
  const policy = read('iam').match(/resource "aws_iam_role_policy" "ecs_secrets" {([\s\S]*?)\n}/)[1];
  return `
${read('variables')}
${factory.slice(factory.indexOf('variable '), factory.indexOf('resource "aws_ssm_parameter"'))}
locals {
  ${shared.match(/ssm_prefix\s*=.*/)[0]}
  ${shared.match(/app_secret_arns = \[[\s\S]*?\n  \]/)[0]}
  aws_ssm_parameter = {
    ${arns.join('\n')}
  }
  factory_mcp_environment = []
  ${ecs.match(/container_definitions = jsonencode\([\s\S]*?\n  }\]\)/)[0]}
  ${policy}
}`
    .replaceAll('data.aws_partition.current.partition', '"aws"')
    .replaceAll('data.aws_caller_identity.current.account_id', '"123456789012"')
    .replaceAll('aws_ssm_parameter.', 'local.aws_ssm_parameter.')
    .replace('aws_ecr_repository.app.repository_url', '"example"')
    .replace('aws_cloudwatch_log_group.app.name', '"logs"')
    .replace('aws_iam_role.ecs_execution.id', '"execution"');
}

function render(cwd, enabled, configured) {
  writeFileSync(cwd + '/main.tf', fixture());
  const args = [
    'console',
    '-var=environment=staging',
    '-var=app_origin=https://example.test',
    '-var=shared_state_bucket=example',
    '-var=alb_certificate_arn=example',
    '-var=alb_listener_rule_priority=300',
    '-var=factory_enabled=' + enabled,
  ];
  if (configured && factory.includes('variable "factory_github_issues_enabled"'))
    args.push('-var=factory_github_issues_enabled=true');
  const output = execFileSync('terraform', args, {
    cwd,
    env: { PATH: process.env.PATH },
    input: 'jsonencode([jsondecode(local.container_definitions)[0].secrets,local.role,jsondecode(local.policy)])\n',
    encoding: 'utf8',
  });
  return JSON.parse(JSON.parse(output));
}

for (const [enabled, configured] of [
  [true, true],
  [true, false],
  [false, true],
]) {
  test(`Hosted Issues binding with Factory=${enabled} and token=${configured}`, async (t) => {
    const cwd = mkdtempSync('.tmp-issues-');
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const [secrets, role, policy] = render(cwd, enabled, configured);
    const refs = Object.fromEntries(secrets.map((s) => [s.name, s.valueFrom]));
    assert.equal(refs[issues], enabled && configured ? prefix + issues : undefined);
    for (const key of [
      openai,
      'FACTORY_GITHUB_APP_ID',
      'FACTORY_GITHUB_APP_INSTALL_ID',
      'FACTORY_GITHUB_APP_PRIVATE_KEY',
    ])
      assert.equal(refs[key], enabled ? prefix + key : undefined);
    assert.equal(role, 'execution');
    assert.deepEqual(policy.Statement, [
      { Effect: 'Allow', Action: ['ssm:GetParameters'], Resource: [...new Set(secrets.map((s) => s.valueFrom))] },
    ]);
    const sent = [];
    const client = githubIssuesClient(cwd, 'example/project', {
      request: async (url, options) => {
        sent.push(options.headers.Authorization);
        return Response.json([]);
      },
    });
    process.env.FACTORY_CREDENTIAL_PROJECT_ROOT = cwd;
    process.env.GH_TOKEN = 'unrelated';
    delete process.env[issues];
    delete process.env[openai];
    const values = { [prefix + issues]: 'synthetic-issues', [prefix + openai]: 'synthetic-openai' };
    for (const key of [issues, openai]) if (refs[key]) process.env[key] = values[refs[key]];
    if (enabled && configured) await client.list();
    else await assert.rejects(client.list(), /Configure FACTORY_GITHUB_ISSUES_TOKEN/);
    assert.deepEqual(sent, enabled && configured ? ['Bearer synthetic-issues'] : []);
  });
}
