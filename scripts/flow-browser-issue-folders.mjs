import assert from 'node:assert/strict';

export async function dragSidebarIssue(page, issue, destination) {
  await issue.hover({ position: { x: 14, y: 14 } });
  const source = await issue.boundingBox();
  assert.ok(source);
  await page.mouse.down();
  await page.mouse.move(source.x + 30, source.y + 14, { steps: 4 });
  await destination.scrollIntoViewIfNeeded();
  const target = await destination.boundingBox();
  assert.ok(target);
  await page.mouse.move(target.x + 15, target.y + 14, { steps: 8 });
  await page.mouse.move(target.x + 16, target.y + 14);
  await page.mouse.up();
}

export async function flowIssueFoldersBrowserChecks(page, issueId, folder) {
  const sidebar = page.locator('#issue-list');
  const member = () => sidebar.locator(`#open-issues [data-issue="${issueId}"]`);
  const group = (name) =>
    sidebar
      .locator('.issue-folder')
      .filter({
        has: page.locator(`[data-folder="${name}"]`),
      })
      .last();
  const target = 'Sidebar folder drag destination';
  const drops = [];
  const track = (request) => {
    if (!request.url().endsWith('/api/flow-action') || request.method() !== 'POST') return;
    if (request.postDataJSON().action === 'folder') drops.push(request.postDataJSON());
  };
  page.on('request', track);
  try {
    assert.equal(await sidebar.locator('summary').getByText('Open', { exact: true }).count(), 0);
    const heading = await page.locator('#sidebar-file-tree > details > summary').first().boundingBox();
    const folderHeading = await group(folder).locator('[data-issue-folder-drop]').boundingBox();
    assert.equal(folderHeading.x, heading.x);
    const appearance = await page.evaluate((folder) => {
      const system = document.querySelector('#sidebar-file-tree .sidebar-folder-name');
      const issue = [...document.querySelectorAll('#issue-list [data-folder]')].find(
        (row) => row.dataset.folder === folder
      );
      const read = (element) => {
        const style = getComputedStyle(element);
        const triangle = getComputedStyle(element.parentElement.querySelector('.folder-disclosure'), '::before');
        return {
          color: style.color,
          font: style.fontFamily,
          size: style.fontSize,
          lineHeight: style.lineHeight,
          height: element.parentElement.getBoundingClientRect().height,
          triangle: triangle.backgroundColor,
          shape: triangle.clipPath,
        };
      };
      return {
        system: read(system),
        issue: read(issue),
        italic: getComputedStyle(issue.querySelector('.issue-folder-name')).fontStyle,
      };
    }, folder);
    assert.deepEqual(appearance.issue, appearance.system);
    assert.equal(appearance.italic, 'italic');
    await group(folder).locator(`[data-issue="${issueId}"]`).waitFor();
    assert.equal(await member().count(), 1);
    assert.equal(await member().getAttribute('draggable'), 'true');
    const disclosure = group(folder).locator('[data-toggle-folder]');
    await disclosure.click();
    assert.equal(await member().isVisible(), false);
    await disclosure.click();
    await member().waitFor();

    await page.locator('#new-folder').click();
    await page.locator('#folder-name').fill(target);
    await page.locator('#folder-form button[type="submit"]').click();
    await page.locator('#folder-dialog').waitFor({ state: 'hidden' });
    const destination = group(target).locator('[data-issue-folder-drop]');
    await destination.waitFor();
    const selected = new URL(page.url()).searchParams.get('issue');
    const wording = page.locator('#request-form [name="wording"]');
    await wording.fill('Unsaved wording stays here during a folder move.');
    await dragSidebarIssue(page, member(), destination);
    await group(target).locator(`[data-issue="${issueId}"]`).waitFor();
    assert.equal(new URL(page.url()).searchParams.get('issue'), selected);
    assert.equal(await wording.inputValue(), 'Unsaved wording stays here during a folder move.');
    assert.equal(await group(folder).locator('.folder-count').textContent(), '0');
    assert.equal(await group(target).locator('.folder-count').textContent(), '1');

    await page.goto(new URL('/?issue=' + issueId, page.url()).href);
    await member().waitFor();
    await dragSidebarIssue(page, member(), group(folder).locator('[data-issue-folder-drop]'));
    await group(folder).locator(`[data-issue="${issueId}"]`).waitFor({ timeout: 15000 });
    await group(folder).locator(`a[data-folder="${folder}"]`).click();
    assert.equal(new URL(page.url()).searchParams.get('folder'), folder);
    await page.getByRole('list', { name: 'Issues in this folder', exact: true }).getByRole('link').waitFor();

    assert.equal(await sidebar.getByText('Unfiled', { exact: true }).count(), 0);
    assert.equal(await sidebar.locator('[data-issue-folder-drop=""]').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Remove from folder', exact: true }).count(), 0);

    await page.reload();
    await group(folder).locator(`[data-issue="${issueId}"]`).waitFor();
    assert.equal(drops.length, 2);
    assert.deepEqual(
      drops.map(({ folder }) => folder),
      [target, folder]
    );
  } finally {
    page.off('request', track);
  }
}
