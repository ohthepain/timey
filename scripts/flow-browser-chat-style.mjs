import assert from 'node:assert/strict';

export async function assertChatHeaderHidden(page) {
  const visibility = {
    breadcrumb: await page.locator('.breadcrumb').isVisible(),
    devRefresh: await page.getByRole('button', { name: 'Refresh', exact: true }).isVisible(),
  };
  assert.deepEqual(visibility, { breadcrumb: false, devRefresh: false });
  return visibility;
}

export async function assertUserMessageBox(messages, text, backgroundColor = 'rgb(35, 37, 37)') {
  const entry = messages.locator('article').filter({ has: messages.page().getByText(text, { exact: true }) });
  await entry.waitFor();
  const style = await entry.evaluate((node) => {
    const { backgroundColor, borderRadius, borderStyle, padding } = getComputedStyle(node);
    const parent = node.parentElement;
    const parentRight =
      parent.getBoundingClientRect().left +
      parent.clientLeft +
      parent.clientWidth -
      parseFloat(getComputedStyle(parent).paddingRight);
    return {
      headerHeight: node.querySelector('.discuss-message-heading').offsetHeight,
      bodyFont: getComputedStyle(node.querySelector('[data-chat-body]')).fontSize,
      backgroundColor,
      borderRadius,
      borderStyle,
      padding,
      rightAligned: Math.abs(node.getBoundingClientRect().right - parentRight) < 1,
    };
  });
  assert.deepEqual(
    style,
    {
      backgroundColor,
      headerHeight: 20,
      bodyFont: '14px',
      borderRadius: '9px',
      borderStyle: 'none',
      padding: '10px',
      rightAligned: true,
    },
    text
  );
  return { text, ...style };
}
