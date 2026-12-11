import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const { stop_hook_active: retry } = JSON.parse(readFileSync(0, 'utf8'));
const check = spawnSync('pnpm', ['format-check'], { encoding: 'utf8', timeout: 15_000 });

if (check.status === 0) {
  console.log('{}');
} else {
  const details = [check.error?.message, check.stdout, check.stderr].filter(Boolean).join('\n').trim();
  const reason = `pnpm format-check failed. Format the files it names and rerun pnpm format-check before reporting completion.\n${details}`;
  console.log(JSON.stringify(retry ? { systemMessage: reason } : { decision: 'block', reason }));
}
