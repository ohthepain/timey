import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { connectedChatFixture, openFromFactory } from './connected-chat-browser-fixture.mjs';

function fixtureMenu() {
  history.replaceState(history.state, '', '?token=private-fixture-url');
  const menu = document.createElement('div');
  menu.id = 'capture-menu';
  menu.setAttribute('role', 'menu');
  menu.style.cssText = 'position:fixed;left:80px;top:200px;width:300px;height:150px;z-index:100;background:white';
  menu.innerHTML =
    '<button aria-pressed="true">Save</button><button>Edit</button><button>Remove</button><div role="dialog">Options</div><input type="password" value="private-fixture-field"><input type="hidden" value="private-fixture-hidden"><p data-sensitive>private-fixture-region</p>';
  menu.querySelectorAll('button').forEach((button) => (button.style.width = '75px'));
  const manual = document.createElement('button');
  manual.textContent = 'Delete';
  manual.style.cssText = 'position:fixed;left:460px;top:220px;width:80px;height:32px;z-index:101';
  document.body.append(menu, manual);
}

async function gesture(page, from, to = from) {
  const rect = await page.locator('.factory-screen-dialog > svg').boundingBox();
  const point = ([x, y]) => [rect.x + (x * rect.width) / 1440, rect.y + (y * rect.height) / 900];
  await page.mouse.move(...point(from));
  await page.mouse.down();
  await page.mouse.move(...point(to), { steps: 5 });
  await page.mouse.up();
}

async function maskPixels(page, image, points) {
  return page.evaluate(
    async ({ image, points }) => {
      const bitmap = new Image();
      bitmap.src = image;
      await bitmap.decode();
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      return points.map(({ x, y }) => Array.from(ctx.getImageData(x + 3, y + 3, 1, 1).data));
    },
    { image, points }
  );
}

async function selectMenu(page) {
  await page.evaluate(fixtureMenu);
  const points = await page
    .locator('#capture-menu input[type=password],#capture-menu [data-sensitive]')
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()));
  points.push({ x: 465, y: 225 });
  const center = async (button) => {
    const box = await button.boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  const controls = page.locator('#capture-menu button');
  const save = await center(controls.first()),
    edit = await center(controls.nth(1));
  await controls.first().hover();
  await page.keyboard.press('Alt+s');
  await page.getByRole('dialog', { name: 'Screen selection' }).waitFor();
  assert.equal(await page.getByLabel('Factory Project Chat').isVisible(), false);
  assert.equal(await page.locator('.factory-screen-dialog image').count(), 0);
  await page.mouse.move(...save);
  await page.locator('.factory-screen-dialog rect.hover').waitFor();
  await gesture(page, save, [edit[0], edit[1] + 3]);
  const outlines = page.locator('.factory-screen-dialog svg g > rect');
  const selected = await outlines.count();
  assert.ok(selected >= 2);
  assert.equal(await page.getByRole('button', { name: /^Remove .* #/ }).count(), 0);
  await page.keyboard.down('Shift');
  await gesture(page, save);
  assert.equal(await outlines.count(), selected - 1);
  await gesture(page, save);
  await page.keyboard.up('Shift');
  assert.equal(await outlines.count(), selected);
  await page.getByRole('button', { name: 'Mask area' }).click();
  await gesture(page, [455, 215], [545, 255]);
  const add = page.getByRole('button', { name: 'Add reference' });
  await page.waitForFunction((el) => !el.disabled, await add.elementHandle());
  await page.getByText('Shared context', { exact: true }).click();
  const preview = JSON.parse(await page.getByRole('dialog', { name: 'Screen selection' }).locator('pre').textContent());
  const image = await page.locator('.factory-screen-dialog > svg').locator('image').getAttribute('href');
  assert.doesNotMatch(JSON.stringify(preview), /private-fixture/);
  const pixels = await maskPixels(page, image, points);
  assert.deepEqual(
    pixels,
    points.map(() => [71, 75, 80, 255])
  );
  await add.click();
  await page.evaluate(() => document.getElementById('capture-menu').remove());
  return { preview, image, points, pixels };
}

function captureRecords(payload) {
  return payload.attachments
    .filter((file) => file.mime !== 'image/png')
    .map((file) => JSON.parse(Buffer.from(file.data, 'base64').toString()));
}

async function submit(page, factory, text) {
  const sent = factory.waitForResponse(
    (r) => r.url().endsWith('/api/project-discuss-action') && r.request().postDataJSON()?.action === 'send'
  );
  await page.getByLabel('Project Chat message').fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const response = await sent;
  assert.equal(response.status(), 200);
  return response.request().postDataJSON();
}

test('connected screen references retain the masked menu and page where each was selected', async (t) => {
  const { project, context, url, appUrl, reply } = await connectedChatFixture(t);
  reply.resolve();
  const factory = await context.newPage();
  const pageWithoutChat = await context.newPage();
  await pageWithoutChat.goto(appUrl);
  await pageWithoutChat.getByRole('button', { name: 'Connect Project Chat' }).waitFor();
  assert.equal(await pageWithoutChat.getByLabel('Screen awareness').count(), 0);
  await factory.goto(url + '/?projectTab=discuss');
  await factory.locator('#discuss-new').click();
  const page = await openFromFactory(factory);
  const actions = [];
  factory.on('request', (req) => {
    if (req.url().endsWith('/api/project-discuss-action')) actions.push(req.postDataJSON());
  });
  await page.getByRole('button', { name: 'Select components' }).click();
  await page.keyboard.press('Escape');
  const { preview, image, points, pixels } = await selectMenu(page);
  await page.getByRole('button', { name: 'Remove reference 1', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Audit', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Ref Rebuild' }).click();
  await page
    .getByRole('dialog', { name: 'Ref Rebuild' })
    .getByText(/For the selected components/)
    .waitFor();
  await page.getByRole('dialog', { name: 'Ref Rebuild' }).getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Select components' }).click();
  await gesture(page, [40, 40]);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Remove reference 2', exact: true }).click();
  await page.getByRole('button', { name: 'Preview screen' }).click();
  await page.getByRole('button', { name: 'Add reference' }).click();
  assert.equal(
    actions.some((a) => a.action === 'send' || JSON.stringify(a).includes('image/png')),
    false
  );
  const sent = await submit(page, factory, 'Move ① below ③');
  const records = captureRecords(sent);
  assert.equal(records.length, 2);
  const [menu, login] = records;
  assert.notEqual(menu.url, login.url);
  assert.equal(menu.url, new URL(appUrl).origin + '/');
  assert.match(login.url, /\/auth\//);
  assert.ok(menu.elements.some((el) => el.role === 'menu'));
  assert.ok(menu.elements.some((el) => el.role === 'dialog'));
  assert.ok(menu.elements.some((el) => el.hovered && el.selected));
  assert.ok(menu.members.length >= 2);
  assert.deepEqual(menu.elements, preview.elements);
  assert.deepEqual(menu.members, preview.members);
  assert.equal(menu.revision, process.env.VITE_FACTORY_REVISION);
  assert.deepEqual(login.members, []);
  assert.deepEqual(
    records.map((r) => r.number),
    [1, 3]
  );
  assert.ok(!menu.elements.some((e) => e.x === 460 && e.y === 220));
  assert.ok(menu.omissions.some((reason) => /mask/i.test(reason)));
  assert.doesNotMatch(JSON.stringify(records), /private-fixture|Project Chat/);
  const images = sent.attachments.filter((file) => file.mime === 'image/png');
  assert.equal(images.length, 2);
  const retainedImage = 'data:image/png;base64,' + images[0].data;
  assert.notEqual(image, retainedImage);
  assert.deepEqual(await maskPixels(page, retainedImage, points), pixels);
  const retained = readdirSync(project, { recursive: true })
    .filter((path) => path.endsWith('.bin'))
    .map((path) => readFileSync(join(project, path)));
  for (const file of sent.attachments)
    assert.ok(
      retained.some((bytes) => bytes.equals(Buffer.from(file.data, 'base64'))),
      file.name
    );
  writeFileSync(join(project, 'sanitized-menu.png'), Buffer.from(images[0].data, 'base64'));
  const observation = factory.waitForResponse(
    (r) => r.url().endsWith('/api/project-discuss-action') && r.request().postDataJSON()?.action === 'send'
  );
  await submit(page, factory, 'What do you see?');
  const observed = await observation;
  assert.equal(observed.status(), 200);
  assert.equal(captureRecords(observed.request().postDataJSON()).length, 1);
  await page.getByLabel('Screen awareness').uncheck();
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toDataURL;
    window.captureCount = 0;
    HTMLCanvasElement.prototype.toDataURL = function (...args) {
      window.captureCount++;
      return original.apply(this, args);
    };
  });
  await page.mouse.move(20, 200);
  await page.keyboard.press('Alt+s');
  await page.waitForTimeout(1700);
  assert.equal(await page.getByRole('dialog', { name: 'Screen selection' }).count(), 0);
  const plain = await submit(page, factory, 'Text only');
  assert.deepEqual(plain.attachments ?? [], []);
  assert.equal(await page.evaluate(() => window.captureCount), 0);
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await page.getByRole('button', { name: 'Connect Project Chat' }).waitFor();
  assert.equal(await page.getByLabel('Screen awareness').count(), 0);
  await page.getByRole('textbox').first().fill('fixture@example.test');
  writeFileSync(
    join(project, 'capture-report.json'),
    JSON.stringify(
      {
        revision: menu.revision,
        environment: 'local Chrome with fixture Factory provider',
        pages: records.map((r) => r.url),
        members: menu.members,
        maskPixels: pixels,
        retainedFiles: sent.attachments.map((f) => f.name),
        textOnlyAttachments: plain.attachments?.length ?? 0,
        observationStatus: observed.status(),
        image: 'sanitized-menu.png',
      },
      null,
      2
    )
  );
  console.log('Sanitized capture evidence', join(project, 'sanitized-menu.png'));
});
