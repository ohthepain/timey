import assert from 'node:assert/strict';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';

const developerCredentials = { username: 'fixture-developer', password: randomUUID() };

const salt = randomBytes(16);
export const developerAccounts = {
  [developerCredentials.username]:
    salt.toString('hex') + ':' + scryptSync(developerCredentials.password, salt, 64).toString('hex'),
};

async function checkHeader(page, icon) {
  const settings = page.locator('#project-settings');
  const [userBox, settingsBox] = await Promise.all([icon.boundingBox(), settings.boundingBox()]);
  assert.ok(userBox);
  assert.ok(settingsBox);
  assert.ok(userBox.x >= settingsBox.x + settingsBox.width - 1);
  assert.ok(Math.abs(userBox.y - settingsBox.y) < settingsBox.height);
  assert.equal((await icon.innerText()).trim(), '');
}

async function checkWrongPassword(page, origin) {
  const response = await page.request.post(origin + '/api/developer-session', {
    headers: { origin, 'x-factory-action': 'manual' },
    data: { action: 'login', username: developerCredentials.username, password: 'incorrect' },
  });
  assert.equal(response.status(), 401);
}

export async function developerSessionBrowserCheck(page, origin, { afterLogin, afterLogout } = {}) {
  await page.goto(origin + '/?projectTab=reports');
  const reports = page.locator('#project-reports').getByRole('heading', { name: 'Reports', exact: true });
  await page.getByRole('tab', { name: 'Reports', selected: true }).waitFor();
  await reports.waitFor();
  const initialUrl = page.url();
  const icon = page.locator('#factory-developer');
  await checkHeader(page, icon);
  await checkWrongPassword(page, origin);
  await icon.click();
  const login = page.getByRole('dialog', { name: 'Factory developer login' });
  await login.getByLabel('Username').fill(developerCredentials.username);
  await login.getByLabel('Password').fill(developerCredentials.password);
  await login.getByRole('button', { name: 'Log in', exact: true }).click();
  await login.waitFor({ state: 'hidden' });
  await reports.waitFor();
  assert.equal(page.url(), initialUrl);
  await afterLogin?.();
  await page.reload();
  await reports.waitFor();
  await icon.click();
  const logout = page.getByText('Log out', { exact: true });
  await logout.waitFor();
  assert.equal((await logout.locator('..').innerText()).trim(), 'Log out');
  const completed = page.waitForResponse(
    (response) => response.url().endsWith('/api/developer-session') && response.request().method() === 'POST'
  );
  await logout.click();
  assert.equal((await (await completed).json()).signedIn, false);
  await afterLogout?.();
  await icon.click();
  await login.waitFor();
  await page.keyboard.press('Escape');
}
