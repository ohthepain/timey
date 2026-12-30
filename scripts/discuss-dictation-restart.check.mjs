import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureTutorial } from './capture-tutorial.mjs';
import { connectedChatFixture } from './connected-chat-browser-fixture.mjs';

const first = 'I want to create an issue about a bug in the dictation. Look where the word go shows up';

function speechFixture() {
  window.SpeechRecognition = class {
    start() {
      window.speak = (transcript, isFinal = true) =>
        this.onresult({ results: [Object.assign([{ transcript }], { isFinal })] });
    }
    stop() {
      if (window.finishFirst) {
        window.speak(window.finishFirst);
        window.finishFirst = '';
      }
      this.onend();
    }
  };
}

async function restart(page, timing) {
  const draft = page.locator('#discuss-draft');
  const mic = page.locator('#discuss-mic');
  const screen = page.locator('#discuss-form');
  async function record(step) {
    const state = await draft.evaluate((field) => [field.value, field.selectionStart, field.selectionEnd]);
    console.log(timing, step, JSON.stringify(state));
    return state;
  }
  await page.locator('#discuss-new').click();
  await page.locator('#discuss-draft:enabled').focus();
  assert.deepEqual(await record('empty'), ['', 0, 0]);
  await page.keyboard.down('Alt');
  await page.keyboard.down('KeyD');
  await page.evaluate(async (text) => {
    const selected = new Promise((resolve) =>
      document.addEventListener('selectionchange', () => resolve(), { once: true })
    );
    window.finishFirst = text;
    window.speak('I want to create', false);
    await selected;
  }, first);
  assert.deepEqual(await record('interim'), ['I want to create', 16, 16]);
  const saved =
    timing === 'settled' &&
    page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/project-discuss-action') &&
        response.request().postDataJSON()?.draft?.text === first &&
        response.ok()
    );
  await mic.click();
  await page.keyboard.up('KeyD');
  await page.keyboard.up('Alt');
  assert.deepEqual(await record('stop'), [first, first.length, first.length]);
  if (saved) await saved;
  const steps = [
    {
      screen,
      control: mic,
      instruction: 'Restart dictation and say “go”.',
      expected: 'Go appears after “shows up”.',
      act: async () => {
        await mic.click();
        assert.deepEqual(await record('restart'), [first, first.length, first.length]);
        await page.evaluate(() => window.speak('Go'));
        const text = first + ' Go';
        assert.deepEqual(await record('Go'), [text, text.length, text.length]);
      },
    },
    {
      screen,
      control: mic,
      instruction: 'Stop dictation.',
      expected: 'The draft keeps both utterances with the caret after Go.',
      act: async () => {
        await mic.click();
        const text = first + ' Go';
        assert.deepEqual(await record('second stop'), [text, text.length, text.length]);
      },
    },
  ];
  if (saved) await captureTutorial('Factory', steps);
  else for (const step of steps) await step.act();
  await mic.click();
  await page.evaluate(() => window.speak('Again'));
  await mic.click();
  const repeated = first + ' Go Again';
  assert.deepEqual(await record('repeat'), [repeated, repeated.length, repeated.length]);
  await draft.focus();
  await draft.press('ControlOrMeta+ArrowUp');
  await draft.press('Home');
  await draft.press('ArrowRight');
  await mic.click();
  await page.evaluate(() => window.speak(' really'));
  await mic.click();
  assert.deepEqual(await record('chosen'), ['I really' + repeated.slice(1), 8, 8]);
}

test('Discuss dictation resumes at the completed transcript or a chosen caret', async (t) => {
  const { context, url } = await connectedChatFixture(t);
  for (const timing of ['immediate', 'settled'])
    await t.test(timing, async () => {
      const page = await context.newPage();
      await page.addInitScript(speechFixture);
      await page.goto(url + '/?projectTab=discuss');
      await restart(page, timing);
      await page.close();
    });
});
