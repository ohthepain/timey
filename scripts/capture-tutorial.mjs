import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function capture(screen) {
  const image = await screen.screenshot({ type: 'jpeg', quality: 84, scale: 'css', animations: 'disabled' });
  return image.toString('base64');
}

function describeControl(node) {
  const params = new URLSearchParams(location.search);
  const page = pageName();
  function pageName() {
    return params.get('projectTab') ?? fallbackPage();
  }
  function fallbackPage() {
    if (node.id.startsWith('closure-review-')) return 'review';
    if (params.has('issue')) return 'issues';
    if (document.querySelector('#project-tab-home')) return 'home';
    return location.pathname.replace(/^blank$/, '');
  }
  const label = node.labels?.item(0)?.innerText;
  const name = [node.getAttribute('aria-label'), node.title, label, node.innerText, node.placeholder, node.id].find(
    Boolean
  );
  const live = {
    name: String(name ?? '').trim(),
    tag: node.localName,
    id: node.id,
    page,
    closure: Boolean(node.closest('[data-closure-entry]')),
    event: 'click',
  };
  function observe(event) {
    if (event.type === 'keydown' && !['Enter', 'Tab', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    live.event = event.type;
    if (event.type === 'keydown') live.key = event.key;
    else delete live.key;
  }
  for (const type of ['input', 'change', 'contextmenu', 'dragstart', 'keydown']) node.addEventListener(type, observe);
  return () => live;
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
  const description = await control.evaluateHandle(describeControl);
  const original = await description.evaluate((read) => read());
  await act();
  const live = await description.evaluate((read) => read()).catch(() => original);
  await description.dispose();
  return { live, before, after: await capture(screen), x, y, width, height, instruction, expected };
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
