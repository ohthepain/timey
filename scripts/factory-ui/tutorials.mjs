import { flowBrowserScenarioNames } from '../browser-scenario-policy.mjs';
export const designBehavior = {
  id: 'design-comment',
  name: flowBrowserScenarioNames['--design-tutorial'],
  title: 'Comment on a selected div',
  question: 'Is it clear which div the comment belongs to?',
  steps: [
    { target: '[data-design-mode]', event: 'click', outcome: 'design', instruction: 'Enter Design mode.' },
    {
      target: '[data-design-target]',
      event: 'click',
      outcome: 'selected',
      instruction: 'Select the highlighted block.',
    },
    { target: '[data-design-comment]', event: 'input', outcome: 'draft', instruction: 'Write a design comment.' },
    { target: '[data-design-save]', event: 'click', outcome: 'saved', instruction: 'Save your comment.' },
  ],
};

const definitions = [designBehavior];

export function deliveryBehaviors(replay) {
  const passed = new Set(
    (replay?.scenarios ?? [])
      .filter(({ passed, name }) => passed === true && typeof name === 'string' && name.trim())
      .map(({ name }) => name.trim())
  );
  return {
    reviewBehaviors: Array.from(passed, (name) => `The browser check “${name}” passed.`),
    tutorials: definitions.filter(({ name }) => passed.has(name)),
  };
}
