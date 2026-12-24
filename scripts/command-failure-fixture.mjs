import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function fixture(t) {
  mkdirSync('.issues', { recursive: true });
  const cwd = mkdtempSync(join(process.cwd(), '.issues/command-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.issues/evidence'), { recursive: true });
  const audit = join(cwd, '.issues/evidence/check-fallow.log');
  const base = 'c8d19ca9e584372af77627869eda5ec47be97d08';
  const output = [
    'Checking refs/heads/topic before push',
    'START fallow: fallow audit --base ' + base + ' --format json --no-cache .',
    'FAIL fallow: ' + audit,
    'New Fallow findings, including warnings, must be repaired.',
    "error: failed to push some refs to 'https://user:secret@example.test/repo'",
  ].join('\n');
  const log = join(cwd, 'publish.log');
  return { audit, base, command: { cwd, log, command: 'git', args: ['push'], code: 1, output } };
}

export function writeAudit({ audit, base }) {
  writeFileSync(
    audit,
    JSON.stringify({
      kind: 'audit',
      base_ref: base,
      verdict: 'pass',
      changed_files_count: 61,
      attribution: { styling_introduced: 130, complexity_inherited: 45, duplication_inherited: 2 },
    })
  );
}
