import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { captureTutorial } from './capture-tutorial.mjs';

export async function tempoBundle() {
  const { build } = await import('vite');
  const entry = resolve('scripts/tempo-example.js');
  const service = '~/lib/TempoService';
  const [bundle] = await build({
    configFile: false,
    oxc: { jsx: { development: false } },
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'tempo-example',
        resolveId(id) {
          if (id === entry || id === service) return id;
        },
        load(id) {
          if (id === service) return 'export const TempoService = { getInstance: () => ({ bpm: 90, setTempo() {} }) };';
          if (id === entry)
            return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { TempoInput } from '/src/components/TempoInput.tsx';
          createRoot(document.querySelector('main')).render(React.createElement(TempoInput));
        `;
        },
      },
    ],
    build: { write: false, lib: { entry, formats: ['iife'], name: 'TempoExample' } },
  });
  return bundle.output[0].code;
}

async function disposable(page, run) {
  const example = await page
    .context()
    .browser()
    .newPage({ viewport: { width: 600, height: 700 } });
  example.setDefaultTimeout(7500);
  try {
    return await run(example);
  } finally {
    await example.close();
  }
}

export function timeyTutorial(page) {
  return disposable(page, async (example) => {
    await example.setContent(`<style>
      body { font: 18px system-ui }
      article { padding: 24px; background: #f8fafc }
      main { margin-top: 16px }
      input, button { font: 24px system-ui; text-align: center; width: 60px; margin-right: 8px; padding: 6px }
    </style><article>Timey · Practice · Tempo in BPM<main></main></article>`);
    await example.addScriptTag({ content: await tempoBundle() });
    const control = example.getByRole('button', { name: 'Increase tempo' });
    const tempo = example.getByLabel('Tempo in BPM');
    assert.equal(await tempo.inputValue(), '90');
    return captureTutorial(
      'Timey',
      [
        {
          control,
          screen: example.locator('article'),
          instruction: 'Increase the tempo by one beat per minute.',
          expected: 'Tempo changes from 90 to 91 BPM.',
          async act() {
            await control.click();
            assert.equal(await tempo.inputValue(), '91');
          },
        },
      ],
      undefined,
      null
    );
  });
}

export function factoryTutorial(page) {
  return disposable(page, async (example) => {
    await example.setContent(`<style>body { font: 16px system-ui }</style>
      <div id="dates"><input type="date" id="closure-review-date"><button id="closure-review-today">Today</button></div>
      <p id="closure-review-status"></p><p id="closure-review-error"></p><div id="closure-review-days"></div>`);
    await example.addStyleTag({ path: 'scripts/factory-ui/closure-review.css' });
    for (const file of ['view-state', 'design-tutorial', 'closure-review-ui']) {
      await example.addScriptTag({ path: 'scripts/factory-ui/' + file + '.js' });
    }
    await example.evaluate(async () => {
      const closedAt = new Date(Date.now() - 86400000).toISOString();
      const entry = { id: 'example', title: 'Example closure', closedAt, behaviors: [], canReopen: true };
      await window
        .createClosureReviewUI({
          request: async () => ({ days: [{ date: closedAt.slice(0, 10), entries: [entry] }] }),
          escape: String,
        })
        .refresh();
    });
    const control = example.getByText('Reopen', { exact: true });
    const comment = example.getByLabel('Comment');
    assert.equal(await comment.isVisible(), false);
    return captureTutorial(
      'Factory',
      [
        {
          control,
          screen: example.locator('article'),
          instruction: 'Expand Reopen on the example closure.',
          expected: 'A comment field appears. The issue remains closed.',
          async act() {
            await control.click();
            assert.equal(await comment.isVisible(), true);
          },
        },
        {
          control: example.locator('#closure-review-today'),
          screen: example.locator('#dates'),
          instruction: 'Select Today.',
          expected: 'Review shows today’s closures.',
          async act() {
            await example.locator('#closure-review-today').click();
            await example.locator('[data-closure-day="' + new Date().toISOString().slice(0, 10) + '"]').waitFor();
          },
        },
      ],
      undefined,
      null
    );
  });
}
