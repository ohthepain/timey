import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('Typecheck the project', () => {
  execFileSync('pnpm', ['run', 'typecheck'], { stdio: 'inherit' });
});

test('Run the full AdminVisibility suite', () => {
  execFileSync(
    'pnpm',
    [
      'exec',
      'vp',
      'test',
      'run',
      'src/components/AdminVisibility.test.tsx',
      '--passWithNoTests=false',
      '--allowOnly=false',
    ],
    { stdio: 'inherit' }
  );
});
