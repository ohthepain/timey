export async function withHealthyBrowserFixture(page, run) {
  // Answer in the page so fixture server load cannot trigger restart recovery.
  const health = await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, options) =>
      input === '/api/health' ? Promise.resolve(new Response(null, { status: 204 })) : fetch(input, options);
  });
  try {
    return await run();
  } finally {
    await health.dispose();
  }
}

export async function fixtureRoute(page, pattern, handler, options) {
  const active = new Set();
  const wrapped = async (route) => {
    const operation = Promise.resolve().then(() => handler(route));
    active.add(operation);
    try {
      await operation;
    } finally {
      active.delete(operation);
    }
  };
  await page.route(pattern, wrapped, options);
  return async (onRemoved) => {
    await page.unroute(pattern, wrapped);
    onRemoved?.();
    await Promise.all(active);
  };
}

export async function observeFlowRefresh(page, service) {
  const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/flow');
  service.flowChanges.notify();
  const response = await refreshed;
  await response.finished();
  return response;
}
