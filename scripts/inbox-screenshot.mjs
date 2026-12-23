import { join } from 'node:path';
export async function inboxScreenshot(subject, name) {
  const folder = process.env.TIMEY_FOCUSED_TEST_OUTPUT;
  if (folder) await subject.screenshot({ path: join(folder, name + '.png'), animations: 'disabled' });
}
