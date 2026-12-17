import assert from 'node:assert/strict';
import { removeBrowserIssue, writeBrowserIssue } from './flow-browser-fixture.mjs';

async function dragBorder(page, panel, handle, fraction, distance) {
  const edge = await handle.boundingBox();
  const before = await panel.boundingBox();
  const transcript = panel.locator('.discuss-messages');
  const initialView = await transcript.boundingBox();
  assert.ok(Math.abs(before.width - edge.width) <= 1);
  assert.ok(Math.abs(before.y - edge.y) <= 1);
  const x = edge.x + fraction * edge.width;
  const y = edge.y + edge.height / 2;
  const target = await handle.evaluate(
    (node, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      return hit === node ? 'divider' : hit?.outerHTML.slice(0, 160);
    },
    { x, y }
  );
  assert.equal(target, 'divider', 'Top border must receive the pointer at ' + JSON.stringify({ x, y, before }));
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (const step of [0.5, 1]) {
    await page.mouse.move(x, y + distance * step, { steps: 3 });
    const after = await panel.boundingBox();
    assert.ok(
      Math.abs(after.height - before.height + distance * step) <= 2,
      'Panel follows the top edge ' + JSON.stringify({ before, after, distance, step })
    );
    assert.ok(Math.abs(after.height + after.y - before.height - before.y) <= 1, 'Bottom remains anchored');
    assert.ok(
      Math.abs((await transcript.boundingBox()).height - initialView.height + distance * step) <= 2,
      'Visible conversation follows the panel height'
    );
  }
  await page.mouse.up();
}

export async function issueChatResizeBrowserCheck({ page, project, service }) {
  const id = '20261217-chat-resize-fixture';
  await writeBrowserIssue(project, { id, title: 'Resize the issue conversation', body: 'Local browser fixture.' });
  try {
    await page.goto('/?issue=' + id);
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/issue-discuss-action') && response.request().postDataJSON().action === 'create'
    );
    await page.locator('#issue-tab-chat').click();
    const conversation = service.projectDiscuss.read((await (await created).json()).selected.id);
    conversation.messages = Array.from({ length: 24 }, (_, index) => ({
      id: 'reply-' + index,
      role: 'assistant',
      status: 'completed',
      text: 'Conversation entry ' + index,
    }));
    service.projectDiscuss.save(conversation);
    await page.reload();
    const panel = page.locator('#issue-discuss-panel');
    const handle = panel.getByRole('separator', { name: 'Resize issue chat' });
    await panel.getByText('Conversation entry 23', { exact: true }).waitFor();
    assert.ok(await panel.locator('.discuss-messages').evaluate((node) => node.scrollHeight > node.clientHeight));
    await dragBorder(page, panel, handle, 0.01, -32);
    await dragBorder(page, panel, handle, 0.99, 48);
  } finally {
    await page.goto('/');
    await removeBrowserIssue(project, id);
  }
}
