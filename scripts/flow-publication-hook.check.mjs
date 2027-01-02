import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { prepareFlowPublication, publishFlowPR } from './factory-ui/flow-delivery.mjs';
import { executeCommand } from './factory-ui/flow-executor.mjs';
import { writeProjectGitSettings } from './factory-ui/project-git-settings.mjs';
import { gitFixture } from './git-fixture.mjs';

function divergentHistory(t) {
  const { root, git } = gitFixture(t, 'publication-source-');
  const remote = gitFixture(t, 'publication-remote-');
  const url = 'git@github.com:test/fixture.git';
  git('remote', 'add', 'selected', url);
  writeFileSync(join(root, '.gitignore'), 'node_modules\n.issues/\n');
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","type":"module","main":"index.js"}\n');
  writeFileSync(join(root, '.fallowrc.json'), '{"entry":["index.js"],"audit":{"gate":"new-only"}}\n');
  cpSync('pnpm-lock.yaml', join(root, 'pnpm-lock.yaml'));
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  mkdirSync(join(root, 'scripts'));
  symlinkSync(resolve('scripts/verify.mjs'), join(root, 'scripts/verify.mjs'));
  mkdirSync(join(root, '.githooks'));
  for (const name of ['pre-push', 'node-path']) cpSync(join('.githooks', name), join(root, '.githooks', name));
  const commit = (file, content) => {
    writeFileSync(join(root, file), content);
    git('add', '.');
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  const common = commit('index.js', 'console.log(1);\n');
  const inherited = commit('inherited.js', 'export const unused = 1;\n');
  const candidate = commit('index.js', 'console.log(2);\n');
  git('switch', '--detach', common);
  const dev = commit('dev.js', 'export const other = 1;\n');
  git('update-ref', 'refs/remotes/selected/dev', dev);
  git('switch', '-c', 'issue', candidate);
  git('config', 'core.hooksPath', '.githooks');
  const config = { provider: 'github', repository: 'test/fixture', remote: 'selected', target: 'dev' };
  writeProjectGitSettings(root, config);
  const provider = {
    config,
    credentials: { session: async () => ({ slug: 'factory' }) },
    findIssueBranchPR: async () => null,
    gh: async () =>
      [
        'dev\t' + dev,
        'number_2\t' + inherited,
        remote.git('for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads/issue'),
      ]
        .filter(Boolean)
        .join('\n'),
    publish: async () => ({ number: 17 }),
  };
  const folder = join(root, '.issues');
  const commands = [];
  const options = {
    provider,
    execute(input) {
      commands.push(input.args[0]);
      return executeCommand({
        ...input,
        environment: {
          ...input.environment,
          GIT_ALLOW_PROTOCOL: 'file',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'url.' + remote.root + '.insteadOf',
          GIT_CONFIG_VALUE_0: url,
        },
      });
    },
  };
  const service = { root, guard() {} };
  const workspace = { checkout: root, branch: 'issue', base: inherited };
  const ctx = {
    issue: { id: 'fixture', title: 'Publish a change' },
    input: { confirmed: true },
    block: { attempts: [] },
    attempt: { id: 'publish' },
    signal: new AbortController().signal,
    onProgress() {},
    flow: {
      target: { remote: 'selected', branch: 'dev' },
      startingPoint: { ref: 'refs/heads/number_2' },
      blocks: [],
      request: {},
    },
  };
  return {
    git,
    remote,
    options,
    commands,
    common,
    inherited,
    candidate,
    async publish(destination) {
      ctx.flow.destination = destination && { branch: destination };
      const { preview } = await prepareFlowPublication(service, ctx, workspace, options);
      ctx.input.previewToken = preview.token;
      return publishFlowPR(service, ctx, workspace, folder, options);
    },
    audit() {
      const directory = join(folder, 'evidence');
      const file = readdirSync(directory)
        .filter((name) => name.endsWith('-summary.json'))
        .sort()
        .at(-1);
      const report = JSON.parse(readFileSync(join(directory, file), 'utf8'));
      t.diagnostic(
        JSON.stringify({
          base: report.base,
          head: report.revision,
          files: report.changed_files,
          passed: report.checks[0].passed,
        })
      );
      return report;
    },
    introduceFinding() {
      writeFileSync(join(root, 'new-dead.js'), 'export const orphan = 1;\n');
      git('add', '.');
      git('commit', '-qm', 'Introduce a new finding');
    },
  };
}

test('Publish uses the pinned destination, rejects a genuine finding and accepts its correction', async (t) => {
  const f = divergentHistory(t);
  await assert.rejects(f.publish('missing'), /Branch unavailable/);
  await assert.rejects(f.publish('dev'), (error) => {
    assert.match(error.commandOutput ?? error.stack, /FAIL fallow/);
    return true;
  });
  assert.equal(f.audit().base, f.common);
  const result = await f.publish();
  assert.equal(result.result.target, 'number_2');
  assert.equal(f.remote.git('rev-parse', 'refs/heads/issue'), f.candidate);
  assert.equal(f.audit().base, f.inherited);
  f.commands.length = 0;
  f.introduceFinding();
  await assert.rejects(f.publish(), (error) => {
    t.diagnostic(error.commandSummary);
    assert.match(error.commandSummary, /Local pre-push Fallow audit/);
    assert.match(error.commandSummary, /introduced dead code/);
    return true;
  });
  assert.deepEqual(f.commands, ['push', 'ls-remote', 'push']);
  assert.equal(f.audit().base, f.candidate);
  assert.equal(f.remote.git('rev-parse', 'refs/heads/issue'), f.candidate);
  f.git('rm', 'new-dead.js');
  writeFileSync(join(f.git('rev-parse', '--show-toplevel'), 'index.js'), 'console.log(3);\n');
  f.git('add', 'index.js');
  f.git('commit', '-qm', 'Correct the new finding');
  await f.publish();
  assert.equal(f.audit().base, f.candidate);
  assert.equal(f.remote.git('rev-parse', 'refs/heads/issue'), f.git('rev-parse', 'HEAD'));
});

test('Publish retries a transient local Fallow rejection through the real hook', async (t) => {
  const f = divergentHistory(t);
  const execute = f.options.execute;
  const commands = [];
  f.options.execute = (input) => {
    commands.push(input.args[0]);
    if (commands.length === 1)
      throw Object.assign(Error('Git push failed'), {
        commandOutput: 'Checking refs/heads/issue before push against ' + f.inherited + '\nFAIL fallow: audit.log',
      });
    return execute(input);
  };
  await f.publish();
  assert.deepEqual(commands, ['push', 'ls-remote', 'push']);
  assert.equal(f.audit().revision, f.candidate);
  assert.equal(f.remote.git('rev-parse', 'refs/heads/issue'), f.candidate);
});

test('Publish stops if the remote branch changes after a local Fallow rejection', async (t) => {
  const f = divergentHistory(t);
  const execute = f.options.execute;
  f.options.execute = (input) => {
    if (input.args[0] === 'ls-remote') return f.common + '\trefs/heads/issue\n';
    return execute(input);
  };
  await assert.rejects(f.publish('dev'), /remote issue branch changed/);
  assert.deepEqual(f.commands, ['push']);
});

test('Publish reconciles the remote after each failed worktree setup and keeps the same commit', async (t) => {
  const f = divergentHistory(t);
  const execute = f.options.execute;
  const binary = join(f.git('rev-parse', '--show-toplevel'), '.issues', 'fixture-audit');
  const message = "could not create a temporary worktree for base ref '" + f.inherited + "'";
  writeFileSync(
    binary,
    '#!/usr/bin/env node\nconsole.log(' +
      JSON.stringify(JSON.stringify({ error: true, message, exit_code: 2 })) +
      ');process.exitCode=2;\n',
    { mode: 0o755 }
  );
  let pushes = 0;
  f.options.execute = (input) => {
    if (input.args[0] === 'push' && ++pushes <= 2)
      input.environment = { ...input.environment, TIMEY_FALLOW_COMMAND: binary };
    return execute(input);
  };
  await f.publish();
  assert.deepEqual(f.commands, ['push', 'ls-remote', 'push', 'ls-remote', 'push']);
  assert.equal(f.remote.git('rev-parse', 'refs/heads/issue'), f.candidate);
  assert.equal(f.audit().revision, f.candidate);
});
