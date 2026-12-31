import { distinctSuggestions } from './chat-recommendations.mjs';
import { LocalNotes } from './local-notes.mjs';
import { requireThat } from './common.mjs';

export function isProjectDiscussionSuggestion(id) {
  return id === 'context-prototype' || id === 'context-yes-to-all';
}

function noteState(root, session, skills) {
  if (!session?.noteContext || session.closedAt) return;
  return liveNote(root, session, skills);
}

function clarificationSkill(session, skills) {
  if (session.noteContext.grilled) return;
  return skills.find(({ skill, name }) => skill && name === session.settings.clarificationSkill);
}

function liveNote(root, session, skills) {
  const notes = new LocalNotes(root).read();
  const index = notes.findIndex(({ id }) => id === session.noteContext.id);
  if (index < 0) return;
  const source = notes[index];
  const available = { next: notes[index + 1], prev: notes[index - 1] };
  if (source.text === session.noteContext.text) {
    available.create = !source.issueId;
    available.delete = true;
    available.grill = clarificationSkill(session, skills);
  }
  return { source, available };
}

export function noteCapabilities(root, session, skills) {
  const { available = {} } = noteState(root, session, skills) ?? {};
  return Object.keys(available).filter((step) => available[step]);
}

function actionLabel(steps) {
  const labels = steps.map(
    (step) =>
      ({
        create: steps.includes('delete') ? 'create' : 'create issue',
        delete: steps.length === 1 ? 'delete note' : 'delete',
        next: 'next',
        prev: 'prev',
      })[step]
  );
  const last = labels.pop();
  const label = labels.length ? labels.join(', ') + ' & ' + last : last;
  return label[0].toUpperCase() + label.slice(1);
}

function validSteps(steps, available) {
  if (!/^(?:grill|(?:create-)?(?:delete-)?(?:next|prev)|create(?:-delete)?|delete)$/.test(steps.join('-')))
    return false;
  return steps.every((step) => typeof step === 'string' && available?.[step]);
}

function noteActionId(key) {
  return key === 'delete-next' ? 'dnextnote' : key;
}

function noteAction(state, steps) {
  if (!validSteps(steps, state?.available)) return;
  const key = steps.join('-');
  const id = noteActionId(key);
  const details = key === 'grill' ? grillPrompt(state.available.grill) : operationPrompt(state, steps);
  return { id, steps, noteId: state.source.id, ...details };
}

function grillPrompt({ name }) {
  return {
    label: name === 'grill-with-docs' ? 'Grill with docs' : 'Grill',
    prompt: `Use the ${name} skill to grill me on turning this note into an issue. Ask the next unresolved question and wait for my answer.`,
  };
}

function operationPrompt({ source, available: { next, prev } }, steps) {
  const { id: targetId } = { next, prev }[steps.at(-1)] || {};
  const label = actionLabel(steps);
  return { label, prompt: operationText(source, steps, targetId), targetId };
}

function operationText(source, steps, targetId) {
  return [
    steps.includes('create') &&
      'Create the issue from the wording and scope agreed in this conversation. Use the issue creation tool and report its result. Factory handles any follow-up only on success. Do not modify notes yourself.',
    steps.includes('delete') && 'Factory will delete source local note ' + source.id + '.',
    targetId && 'Factory will open the discussion of local note ' + targetId + '.',
  ]
    .filter(Boolean)
    .join(' ');
}

export function deleteAndAdvance(root, session) {
  return noteAction(noteState(root, session, []), ['delete', 'next']);
}

function contextualPrompts({ messages }) {
  const { role, status, recommendations = [] } = messages.findLast((message) => !message.localNoteId) || {};
  return role === 'assistant' && status === 'completed' ? recommendations : [];
}

function resolveSuggestion(state, entry) {
  if (entry.steps) return noteAction(state, entry.steps);
  if (
    /^(?:(?:create(?: issue)?|delete(?: note)?)(?:, delete)?(?: & (?:next|prev|delete))?|next|prev)$/i.test(entry.label)
  )
    return;
  return entry;
}

export function discussionRecommendations(root, session, skills) {
  const prompts = contextualPrompts(session);
  if (!session.noteContext) return prompts.filter((entry) => !entry.steps);
  const state = noteState(root, session, skills);
  const entries = [...prompts, { steps: ['next'] }, { steps: ['prev'] }];
  return distinctSuggestions(entries.map((entry) => resolveSuggestion(state, entry)));
}

function currentTarget(notes, index, operation) {
  if (!operation.targetId) return;
  const target = notes[index + { prev: -1, next: 1 }[operation.steps.at(-1)]];
  requireThat(target?.id === operation.targetId, 'The local note order changed. Choose a current prompt.');
  if (operation.targetText !== undefined)
    requireThat(target.text === operation.targetText, 'The destination note changed.');
  return target;
}

function validateSource(source, context, steps) {
  requireThat(source && source.id === context.id, 'This local note no longer exists.');
  if (steps.some((step) => ['create', 'delete'].includes(step)))
    requireThat(source.text === context.text, 'Open the current note again before changing it.');
}

export function currentNoteRecommendation(root, { recommendation: operation }, context, checkTarget = true) {
  const notes = new LocalNotes(root);
  const state = notes.view();
  const index = state.notes.findIndex(({ id }) => id === operation.noteId);
  const source = state.notes[index];
  validateSource(source, context, operation.steps);
  const target = checkTarget ? currentTarget(state.notes, index, operation) : undefined;
  return { operation, notes, basis: state.basis, source, target };
}

function validateLink(source, issueId) {
  if (issueId) requireThat(source.issueId === issueId, 'The linked issue changed.');
}
function needsProvider(steps, issueId) {
  if (!steps || steps.includes('grill')) return true;
  return steps.includes('create') && !issueId;
}

export async function executeNoteRecommendation(root, message, visit, noteContext, issueId, persist = () => {}) {
  const steps = message.recommendation?.steps;
  if (needsProvider(steps, issueId)) return null;
  const { notes, basis, source, target } = currentNoteRecommendation(root, message, noteContext);
  validateLink(source, issueId);
  const finish = () => {
    requireThat(notes.view().basis === basis, 'Local notes changed. Choose a current prompt.');
    if (steps.includes('delete')) {
      persist({
        deleting: notes
          .read()
          .filter((note) => note.id !== source.id)
          .map((note) => note.id),
      });
      notes.deleteDiscussed(source, noteContext, basis);
      persist({ deleted: true });
    }
  };
  if (target) await visit(target, finish);
  else finish();
  return noteOutcome(steps, target);
}

function noteOutcome(steps, target) {
  return {
    text: [
      steps.includes('delete') && 'Deleted the source note.',
      target && 'Opened the discussion for the selected note.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}
