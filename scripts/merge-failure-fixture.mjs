import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { executeCommand } from './factory-ui/flow-executor.mjs';

export async function mergeFailures(t, root) {
  const cwd = mkdtempSync(join(root, 'merge-replay-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q', '-b', 'topic');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.hooksPath', join(cwd, '.git/hooks'));
  const edit = (color) => {
    writeFileSync(join(cwd, 'theme.css'), 'body { color: ' + color + ' }\n');
    git('add', 'theme.css');
    git('commit', '-qm', color);
  };
  writeFileSync(join(cwd, 'pnpm-lock.yaml'), 'current\n');
  git('add', 'pnpm-lock.yaml');
  edit('red');
  git('switch', '-qc', 'upstream');
  edit('blue');
  git('switch', '-q', 'topic');
  edit('green');
  async function failure(id, args, earlierOutput) {
    const folder = join(root, '.issues/factory-ui/flow-evidence', id);
    mkdirSync(folder, { recursive: true });
    const log = join(folder, 'command.log');
    if (earlierOutput) copyFileSync(earlierOutput, log);
    const startedAt = new Date().toISOString();
    const result = await executeCommand({
      command: 'git',
      args,
      cwd,
      log,
      signal: new AbortController().signal,
      onProgress() {},
    }).catch((error) => error);
    assert.equal(result.exitCode, 1, String(result));
    return {
      id,
      startedAt,
      endedAt: new Date().toISOString(),
      status: 'blocked',
      summary: result.commandSummary,
      evidence: result.evidence,
    };
  }
  const conflict = await failure('conflict', ['merge', 'upstream']);
  writeFileSync(join(cwd, 'theme.css'), 'body { color: purple }\n');
  git('add', 'theme.css');
  mkdirSync(join(cwd, 'node_modules/.pnpm'), { recursive: true });
  writeFileSync(join(cwd, 'node_modules/.pnpm/lock.yaml'), 'old\n');
  const hook = join(cwd, '.git/hooks/pre-commit');
  writeFileSync(
    hook,
    `#!/bin/sh
echo 'error: token=hidden-value'
exec node "${resolve('scripts/verify.mjs')}" --staged --audit-only
`,
    { mode: 0o755 }
  );
  const dependency = await failure('dependency', ['commit', '--no-edit'], conflict.evidence[0].path);
  assert.doesNotMatch(dependency.evidence[0].commandError.original, /CONFLICT|hidden-value/);
  const path = readFileSync(dependency.evidence[0].path, 'utf8').match(/^Verification summary: (.+)$/m)[1];
  const report = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(report.errorCode, 'PREFLIGHT_DEPENDENCIES');
  assert.deepEqual(report.checks, []);
  writeFileSync(hook, '#!/bin/sh\nexit 1\n');
  const missing = await failure('missing', ['commit', '--no-edit']);
  writeFileSync(hook, "#!/bin/sh\necho 'error: invalid configuration token=hidden-value'\nexit 1\n");
  const sensitive = await failure('sensitive', ['commit', '--no-edit']);
  return { conflict, dependency, missing, sensitive };
}
