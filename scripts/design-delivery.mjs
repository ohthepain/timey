import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { readApprovedDesign } from './design-handoff.mjs';

async function approvedFrame(page, html) {
  await page.context().setOffline(true);
  await page.route('**/*', (route) => route.abort());
  const url = 'https://design-comparison.invalid/';
  await page.route(url, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style><iframe sandbox="allow-scripts"></iframe>',
    })
  );
  await page.goto(url);
  const iframe = page.locator('iframe');
  await iframe.evaluate(
    (node, source) =>
      new Promise((resolve) => {
        node.onload = () => resolve(true);
        node.srcdoc = source;
      }),
    html
  );
  return (await iframe.elementHandle()).contentFrame();
}

async function snapshot(page, frame, step) {
  const outcome = await step.observe(frame);
  if (outcome === undefined) throw Error('Missing observation');
  const bounds = await frame.locator(step.selector).boundingBox();
  if (!bounds) throw Error('Missing element');
  const png = await page.screenshot({ animations: 'disabled', timeout: 10000 });
  return { image: 'data:image/png;base64,' + png.toString('base64'), bounds, outcome };
}

async function startFrame(page, scenario, html) {
  if (html) return approvedFrame(page, html);
  await scenario.open(page);
  return page.mainFrame();
}

async function side(browser, viewport, scenario, html) {
  const page = await browser.newPage({ viewport, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const states = [];
  try {
    const frame = await startFrame(page, scenario, html);
    for (const step of scenario.steps) {
      await step.act?.(frame);
      states.push(await snapshot(page, frame, step));
    }
  } catch {
    states.push(null);
  } finally {
    await page.close();
  }
  return states;
}

async function changedPixels(images) {
  const [a, b] = await Promise.all(
    images.map(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const { width, height } = image;
      const ctx = new OffscreenCanvas(width, height).getContext('2d');
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, width, height).data;
    })
  );
  return a.length !== b.length || a.some((channel, i) => Math.abs(channel - b[i]) > 1);
}

async function differences(comparator, approved, delivered) {
  if (!approved) return ['Missing approved evidence. Check the scenario and retained prototype.'];
  if (!delivered) return ['Missing delivery evidence. Check the interaction, target or page.'];
  const checks = {
    bounds: 'Layout differs at the selected element.',
    outcome: 'Behavior differs from the approved result.',
  };
  const result = Object.entries(checks)
    .filter(([key]) => !isDeepStrictEqual(approved[key], delivered[key]))
    .map(([, message]) => message);
  if (await comparator.evaluate(changedPixels, [approved.image, delivered.image]))
    result.push('Appearance differs in the viewport.');
  return result;
}

async function comparisonRow(comparator, state, approved, delivered) {
  return {
    state,
    approved: approved?.image,
    delivered: delivered?.image,
    differences: await differences(comparator, approved, delivered),
  };
}
async function compare(browser, scenario, html) {
  const comparator = await browser.newPage();
  const rows = [];
  for (const viewport of scenario.viewports) {
    const approved = await side(browser, viewport, scenario, html);
    const delivered = await side(browser, viewport, scenario);
    for (const [index, { name }] of scenario.steps.entries())
      rows.push(
        await comparisonRow(
          comparator,
          name + ' · ' + viewport.width + ' × ' + viewport.height,
          approved[index],
          delivered[index]
        )
      );
  }
  await comparator.close();
  return rows;
}

async function run(browser, scenario, version) {
  const rows = await compare(browser, scenario, version.html);
  const initial = rows.flatMap((row) => row.differences.map((note) => row.state + ' · ' + note));
  if (!initial.length) return { rows, initial, correction: 'No differences detected in these checks.' };
  let correction;
  try {
    correction = await scenario.correct([...initial]);
  } catch {
    correction = 'Correction failed. Review the worker logs.';
  }
  return { rows: await compare(browser, scenario, version.html), initial, correction };
}

async function pinnedDesign(root, report, versionId) {
  const approval = JSON.parse(await readApprovedDesign(root, report, versionId));
  const issueId = parse(report.split(/^---\s*$/m)[1]).id;
  const version = approval.version;
  if (!issueId || version.id !== versionId || !version.html) throw Error('Missing pinned runnable version.');
  return { issueId, version, approvalId: approval.id };
}

function validateScenario(scenario) {
  const populated = [scenario.steps, scenario.viewports].every((items) => Array.isArray(items) && items.length);
  if (!populated || typeof scenario.correct !== 'function')
    throw Error('Provide states, viewport sizes and a correction routine.');
}

export async function deliveryReport(root, report, versionId, scenario) {
  const { issueId, version, approvalId } = await pinnedDesign(root, report, versionId);
  validateScenario(scenario);
  const require = createRequire(import.meta.url);
  const { chromium } = createRequire(require.resolve('@playwright/cli/package.json'))('playwright');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const result = await run(browser, scenario, version);
    return {
      issueId,
      approvalId,
      versionId,
      prototypeSimulations: version.simulated || [],
      missing: version.missing || [],
      engineering: await scenario.engineering(),
      ...result,
    };
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [issue, versionId, script, output] = process.argv.slice(2);
  if (!output) throw Error('Supply the issue report, approved version ID, trusted scenario module and output path.');
  const scenario = await import(pathToFileURL(script).href);
  const result = await deliveryReport(process.cwd(), await readFile(issue, 'utf8'), versionId, scenario);
  await writeFile(output, JSON.stringify(result), { flag: 'wx', mode: 0o600 });
}
