import { join } from 'node:path';
import assert from 'node:assert/strict';

export async function factoryThemeBrowserCheck(browser, url, output) {
  const context = await browser.newContext({ colorScheme: 'dark' });
  try {
    const visit = await context.newPage();
    await visit.goto(url);
    const picker = visit.getByRole('radiogroup', { name: 'Factory appearance' });
    const radio = (name) => picker.getByRole('radio', { name, exact: true });
    for (const name of ['Dark', 'Light', 'System']) {
      assert.equal(await radio(name).isVisible(), true);
    }
    const color = () => visit.locator('html').evaluate((html) => getComputedStyle(html).backgroundColor);
    assert.equal(await radio('System').isChecked(), true);
    const dark = await color();
    await visit.emulateMedia({ colorScheme: 'light' });
    const light = await color();
    assert.notEqual(light, dark);
    for (const [name, device, expected] of [
      ['Dark', 'light', dark],
      ['Light', 'dark', light],
    ]) {
      await radio(name).check();
      assert.equal(await color(), expected);
      await visit.emulateMedia({ colorScheme: name.toLowerCase() });
      await visit.emulateMedia({ colorScheme: device });
      assert.equal(await color(), expected);
      await visit.goto('about:blank');
      await visit.goto(url);
      assert.equal(await radio(name).isChecked(), true);
      assert.equal(await color(), expected);
      await visit.screenshot({ path: join(output, 'factory-theme-' + name.toLowerCase() + '.png') });
      const selected = await radio(name).evaluate((input) => getComputedStyle(input.parentElement).backgroundColor);
      assert.notEqual(selected, 'rgba(0, 0, 0, 0)');
    }
    await radio('System').check();
    assert.equal(await color(), dark);
  } finally {
    await context.close();
  }
}
