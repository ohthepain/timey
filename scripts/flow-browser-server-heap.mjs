import { fixtureRoute } from './flow-browser-routes.mjs';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';

const heapPath = '/api/server-heap';
const mib = 1024 ** 2;
const gib = 1024 ** 3;

function assertReadableSize(text, bytes, diagnostic) {
  const [amount, unit] = text.split(' ');
  assert.equal(unit, bytes >= gib ? 'GiB' : 'MiB', diagnostic);
  const unitBytes = unit === 'GiB' ? gib : mib;
  const tolerance = unit === 'GiB' ? gib / 20 : mib / 2;
  assert.ok(Math.abs(Number(amount) * unitBytes - bytes) <= tolerance, diagnostic);
}

function observeHeapSamples(page) {
  return page.addInitScript((path) => {
    const originalFetch = window.fetch;
    const samples = [];
    window.heapBrowserSamples = samples;
    window.stopHeapBrowserObserver = () => {
      window.fetch = originalFetch;
      delete window.heapBrowserSamples;
      delete window.stopHeapBrowserObserver;
    };
    window.fetch = async function (...args) {
      if (args[0] !== path) return originalFetch.apply(this, args);
      const response = await originalFetch.apply(this, args);
      const bytes = response.ok ? await response.clone().json() : {};
      const reading = document.querySelector('header .server-heap');
      const sample = { ...bytes, status: response.status, navigationTime: performance.timeOrigin, label: null };
      samples.push(sample);
      // The heap poll writes the header before scheduling its next request.
      const observer = new MutationObserver(() => {
        sample.label = reading.textContent;
        observer.disconnect();
      });
      observer.observe(reading, { childList: true });
      return response;
    };
  }, heapPath);
}

// These ranges reproduced the row jump in Chromium before the header change.
const wrapWidths = [
  ...Array.from({ length: 4 }, (_, index) => 266 + index),
  ...Array.from({ length: 16 }, (_, index) => 284 + index),
  ...Array.from({ length: 34 }, (_, index) => 673 + index),
];

function measureHeapLayout(reading) {
  const header = reading.closest('header').getBoundingClientRect();
  const readout = reading.getBoundingClientRect();
  const textRange = document.createRange();
  textRange.selectNodeContents(reading);
  const text = textRange.getBoundingClientRect();
  return {
    label: reading.textContent,
    viewportWidth: innerWidth,
    readoutX: readout.x,
    readoutY: readout.y,
    readoutWidth: readout.width,
    readoutHeight: readout.height,
    headerHeight: header.height,
    workspaceTop: document.querySelector('#app').getBoundingClientRect().top,
    textLines: textRange.getClientRects().length,
    textFits: [
      text.width > 0,
      text.left >= readout.left,
      text.right <= Math.min(readout.right, document.documentElement.clientWidth),
      text.top >= header.top,
      text.bottom <= header.bottom,
    ].every(Boolean),
  };
}

function assertStableHeapLayouts(observations) {
  for (const { width, samples } of observations) {
    const expected = samples[0];
    for (const sample of samples) {
      const diagnostic = `Heap layout at ${width}px after "${sample.label}"`;
      assert.equal(sample.viewportWidth, width, diagnostic);
      assert.equal(sample.readoutX, expected.readoutX, diagnostic);
      assert.equal(sample.readoutY, expected.readoutY, diagnostic);
      assert.equal(sample.headerHeight, expected.headerHeight, diagnostic);
      assert.equal(sample.workspaceTop, expected.workspaceTop, diagnostic);
      assert.equal(sample.textLines, 1, diagnostic);
      assert.ok(sample.textFits, diagnostic);
    }
  }
}

async function pauseHeapClock(page) {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'));
}

async function checkHeapLayout({ page, output, poll, limitBytes, limitLabel }) {
  // Playwright pauses the clock for the entire browser context.
  const layoutPage = await page
    .context()
    .browser()
    .newPage({ baseURL: new URL(page.url()).origin });
  try {
    const fixtures = [
      ...[
        ['9 MiB', 9 * mib],
        ['999 MiB', 999 * mib],
        ['1.1 GiB', Math.round(1.1 * gib)],
      ].map(([used, usedBytes]) => ({
        label: `Heap ${used} / ${limitLabel}`,
        response: { status: 200, json: { usedBytes, limitBytes } },
      })),
      {
        label: 'Heap unavailable',
        response: { status: 503, json: { error: 'The test made the heap reading unavailable.' } },
      },
    ];
    let fixtureIndex = 0;
    await layoutPage.route('**' + heapPath, (route) => {
      const { response } = fixtures[fixtureIndex++ % fixtures.length];
      return route.fulfill(response);
    });
    await pauseHeapClock(layoutPage);
    const widths = [240, ...wrapWidths, 320, 390, 1180, 1181, 1440];
    const reading = layoutPage.locator('header .server-heap');
    const observations = [];
    for (const width of widths) {
      await layoutPage.setViewportSize({ width, height: 960 });
      const samples = [];
      for (const { label } of fixtures) {
        if (fixtureIndex === 0) {
          await layoutPage.goto('/');
          await layoutPage.getByRole('switch', { name: 'Dev mode' }).check();
          // The initial server status can remove the Restart control and reflow the header.
          await poll(
            () => layoutPage.locator('#connection-status').textContent(),
            (text) => text.includes('Live'),
            'The Factory header did not finish loading.'
          );
          await poll(
            () => layoutPage.locator('[data-server-toggle]').isEnabled(),
            Boolean,
            'The Factory action controls did not finish loading.'
          );
        } else await layoutPage.clock.fastForward(2000);
        await reading.and(layoutPage.getByText(label, { exact: true })).waitFor({ timeout: 15_000 });
        samples.push(await reading.evaluate(measureHeapLayout));
      }
      observations.push({ width, samples });
    }
    writeFileSync(join(output, 'server-heap-layout.json'), JSON.stringify(observations, null, 2) + '\n');
    assertStableHeapLayouts(observations);
  } finally {
    await layoutPage.close();
  }
}

export async function serverHeapBrowserChecks({ page, baseURL, output, poll, observeBrowserPage }) {
  const context = await page.context().browser().newContext({ baseURL, viewport: page.viewportSize() });
  try {
    const heapPage = await context.newPage();
    observeBrowserPage(heapPage);
    await pauseHeapClock(heapPage);
    await checkHeapReadings({ page: heapPage, output, poll });
  } finally {
    await context.close();
  }
}

async function checkHeapReadings({ page, output, poll }) {
  const header = page.locator('header .server-heap');
  const screenshot = (name) => page.screenshot({ path: join(output, name + '.png'), fullPage: true });
  const expectedLimitBytes = getHeapStatistics().heap_size_limit;
  const sampleObserver = await observeHeapSamples(page);

  const readSample = async (select, status = 200) => {
    const { sample } = await poll(
      async () => {
        const samples = await page.evaluate(() => window.heapBrowserSamples);
        return { sample: select(samples), renderedLabel: await header.textContent() };
      },
      ({ sample }) => sample?.label != null,
      'The header did not render the selected heap response.'
    );
    const { label, usedBytes, limitBytes } = sample;
    const diagnostic = JSON.stringify({ usedBytes, limitBytes, renderedLabel: label });
    assert.equal(sample.status, status, diagnostic);
    assert.ok(await header.isVisible(), diagnostic);
    if (status === 503) {
      assert.equal(label, 'Heap unavailable', diagnostic);
    } else {
      assert.ok(usedBytes > 0, diagnostic);
      assert.equal(limitBytes, expectedLimitBytes, diagnostic);
      assert.match(label, /^Heap [\d.]+ (MiB|GiB) \/ [\d.]+ (MiB|GiB)$/, diagnostic);
      const [used, limit] = label.slice(5).split(' / ');
      assertReadableSize(used, usedBytes, diagnostic);
      assertReadableSize(limit, limitBytes, diagnostic);
    }
    return sample;
  };

  const heapRoute = '**' + heapPath;
  const sameLabelBytes = [mib, mib + 1];
  const fixtures = [
    ...sameLabelBytes.map((usedBytes) => ({ status: 200, json: { usedBytes, limitBytes: expectedLimitBytes } })),
    { status: 503, json: { error: 'The test made the heap reading unavailable.' } },
  ];
  const fulfillFixture = (route) => route.fulfill(fixtures.shift());
  let removeHeap;
  try {
    await page.goto('/');
    await page.getByRole('switch', { name: 'Dev mode' }).check();
    const initial = await readSample((samples) => samples[0]);
    await page.clock.fastForward(2000);
    const refreshed = await readSample((samples) => samples[1]);
    assert.equal(refreshed.navigationTime, initial.navigationTime);
    await screenshot('server-heap-live');

    removeHeap = await fixtureRoute(page, heapRoute, fulfillFixture, { times: fixtures.length });
    const firstRounded = (samples) => samples.findIndex(({ usedBytes }) => usedBytes === sameLabelBytes[0]);
    await page.clock.fastForward(2000);
    const first = await readSample((samples) => samples[firstRounded(samples)]);
    await page.clock.fastForward(2000);
    const second = await readSample((samples) => samples[firstRounded(samples) + 1]);
    const sameLabel = [first, second];
    assert.deepEqual(
      sameLabel.map(({ usedBytes }) => usedBytes),
      sameLabelBytes
    );
    assert.equal(sameLabel[0].label, sameLabel[1].label);
    for (const sample of sameLabel) assert.equal(sample.navigationTime, initial.navigationTime);

    await page.clock.fastForward(2000);
    const unavailable = await readSample((samples) => samples.find(({ status }) => status === 503), 503);
    assert.equal(unavailable.navigationTime, initial.navigationTime);
    await screenshot('server-heap-unavailable');
    await page.clock.fastForward(2000);
    const recovered = await readSample((samples) => {
      const index = samples.findIndex(({ status }) => status === 503);
      return index >= 0 ? samples[index + 1] : undefined;
    });
    assert.equal(recovered.navigationTime, initial.navigationTime);

    await checkHeapLayout({
      page,
      output,
      poll,
      limitBytes: expectedLimitBytes,
      limitLabel: initial.label.split(' / ')[1],
    });

    writeFileSync(
      join(output, 'server-heap.json'),
      JSON.stringify(
        {
          serverPid: process.pid,
          expectedLimitBytes,
          initial,
          refreshed,
          sameLabel,
          unavailable: unavailable.label,
          recovered,
        },
        null,
        2
      ) + '\n'
    );
  } finally {
    await removeHeap?.();
    await sampleObserver.dispose();
    await page.evaluate(() => window.stopHeapBrowserObserver?.());
  }
}
