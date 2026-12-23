import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function capture(screen) {
  const image = await screen.screenshot({ type: 'jpeg', quality: 84, scale: 'css', animations: 'disabled' });
  return image.toString('base64');
}

async function captureStep({ control, screen, instruction, expected, act }) {
  const before = await capture(screen);
  const frame = await screen.boundingBox();
  const box = await control.boundingBox();
  if (!frame || !box) throw Error('The tutorial screen and control must be visible.');
  const x = (box.x - frame.x) / frame.width;
  const y = (box.y - frame.y) / frame.height;
  const width = box.width / frame.width;
  const height = box.height / frame.height;
  if (Math.min(x, y, 1 - (x + width), 1 - (y + height)) < 0)
    throw Error('Capture the entire highlighted control inside the tutorial screen.');
  await act();
  return { before, after: await capture(screen), x, y, width, height, instruction, expected };
}

export async function captureTutorial(surface, steps, issueId, output = process.env.TIMEY_FOCUSED_TEST_OUTPUT) {
  const tutorial = { surface, steps: [], issueId };
  for (const step of steps) tutorial.steps.push(await captureStep(step));
  if (output) {
    await mkdir(output, { recursive: true });
    await writeFile(join(output, 'tutorial-' + randomUUID() + '.json'), JSON.stringify(tutorial));
  }
  return tutorial;
}
