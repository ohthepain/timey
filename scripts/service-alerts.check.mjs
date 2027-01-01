import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('ECS and Factory incident emails through the Lambda handler', () => {
  execFileSync('python3', ['-B', 'scripts/service-alerts.py'], { stdio: 'inherit' });
});
