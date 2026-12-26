import { LocalNotes } from './local-notes.mjs';

function recommendation(id, label, prompt) {
  return { id, label, prompt };
}

const prototypeSuggestion = 'context-prototype';
const yesToAllSuggestion = 'context-yes-to-all';
const prototypeLabel = 'Prototype';
const yesToAllLabel = 'Yes to all';

export const projectSuggestionInstructions =
  'In the timey-recommendations object, include prototypePrompt only when the conversation defines a specific UI change clearly enough to prototype and a prototype is a useful next step. Write the prompt as a request to build that prototype now. Name the affected UI and include the agreed behavior and constraints. Omit prototypePrompt when the change is still unclear or a prototype is no longer needed. Include yesToAll: true only when your reply asks at least two unresolved questions and answering yes to every question is meaningful. Omit yesToAll for a single question, open-ended questions, or mutually exclusive choices. Use these fields for Prototype and Yes to all instead of adding them to the recommendations array. Suggestions are chat prompts and never replace required approvals.';

export function projectDiscussionSuggestions({ prototypePrompt, yesToAll }, recommendations) {
  const prompt = typeof prototypePrompt === 'string' ? prototypePrompt.trim().slice(0, 2000) : '';
  return [
    ...(prompt ? [recommendation(prototypeSuggestion, prototypeLabel, prompt)] : []),
    ...(yesToAll === true ? [recommendation(yesToAllSuggestion, yesToAllLabel, yesToAllLabel)] : []),
    ...recommendations.filter(
      ({ label }) => ![prototypeLabel.toLowerCase(), yesToAllLabel.toLowerCase()].includes(label.toLowerCase())
    ),
  ];
}

export function isProjectDiscussionSuggestion(id) {
  return id === prototypeSuggestion || id === yesToAllSuggestion;
}

const createPrompt =
  'Create the issue from the wording and scope agreed in this conversation. Use the issue creation tool and report its result.';

function navigationPrompt(id, label, target) {
  if (!target) return [];
  return [
    {
      ...recommendation(id, label, `Open the discussion of local note ${target.id} using its current text.`),
      targetId: target.id,
    },
  ];
}

function creationPrompts(note, next) {
  if (note.issueId) return [];
  const create = recommendation('create', 'Create issue', createPrompt);
  if (!next) return [create];
  return [
    create,
    {
      ...recommendation(
        'create-delete-next',
        'Create, delete & next',
        `${createPrompt} After issue creation succeeds, Factory should delete source local note ${note.id} and open the discussion of note ${next.id}. If issue creation fails, keep the source note and stay here.`
      ),
      targetId: next.id,
    },
  ];
}

function noteRecommendations(root, session, skills) {
  const { notes } = new LocalNotes(root).view();
  const index = notes.findIndex(({ id }) => id === session.noteContext.id);
  if (index < 0) return [];
  const note = notes[index];
  const next = notes[index + 1];
  return [
    ...creationPrompts(note, next),
    recommendation('delete', 'Delete note', `Delete only the source local note ${note.id}.`),
    ...(!session.closedAt && note.text === session.noteContext.text
      ? [
          {
            ...recommendation('dnextnote', 'Delete & next', '/dnextnote'),
            targetId: next?.id,
          },
        ]
      : []),
    ...navigationPrompt('next', 'Next', next),
    ...navigationPrompt('prev', 'Prev', notes[index - 1]),
    ...grillingRecommendation(session, skills),
  ].map((entry) => ({ ...entry, noteId: note.id }));
}

function grillingRecommendation(session, skills) {
  const selected = skills.filter(({ skill }) => skill).find(({ name }) => name === session.settings.clarificationSkill);
  if (!selected || session.noteContext.grilled) return [];
  const label = { 'grill-with-docs': 'Grill with docs' }[selected.name] ?? 'Grill';
  return [
    recommendation(
      'grill',
      label,
      `Use the ${selected.name} skill to grill me on turning this note into an issue. Ask the next unresolved question and wait for my answer.`
    ),
  ];
}

function baseRecommendations(root, session, skills) {
  if (session.noteContext) return noteRecommendations(root, session, skills);
  return [];
}

function contextualPrompts({ messages }) {
  const { role, status, recommendations = [] } = messages.at(-1) || {};
  return role === 'assistant' && status === 'completed' ? recommendations : [];
}

function showConversationControls(session) {
  return session.noteContext || !session.messages.some(({ status }) => status === 'completed');
}

export function discussionRecommendations(root, session, skills) {
  const controls = showConversationControls(session) ? baseRecommendations(root, session, skills) : [];
  return [...threadPrompts(session), ...controls];
}

function threadPrompts(session) {
  const prompts = contextualPrompts(session);
  if (!session.noteContext && session.ownership?.kind !== 'issue') return prompts;
  const catchUp = recommendation('context-catch-up', 'Catch up', '$catch-up');
  const suggestions = prompts.filter(
    ({ label, prompt }) => label.toLowerCase() !== 'catch up' && prompt !== catchUp.prompt
  );
  return [...suggestions, catchUp];
}

function noteDirection(id) {
  return id === 'prev' ? -1 : 1;
}

function currentTarget(notes, index, { id, targetId }) {
  if (!targetId && id !== 'dnextnote') return undefined;
  const target = notes[index + noteDirection(id)];
  if (target?.id !== targetId) throw Error('The local note order changed. Choose a current prompt.');
  return target;
}

export function currentNoteRecommendation(root, { recommendation: operation }) {
  const notes = new LocalNotes(root);
  const state = notes.view();
  const index = state.notes.findIndex(({ id }) => id === operation.noteId);
  if (index < 0) throw Error('This local note no longer exists.');
  return {
    operation,
    notes,
    basis: state.basis,
    source: state.notes[index],
    target: currentTarget(state.notes, index, operation),
  };
}

export async function executeNoteRecommendation(root, message, visit, noteContext) {
  if (!['delete', 'dnextnote', 'next', 'prev'].includes(message.recommendation?.id)) return null;
  const { operation, notes, basis, source, target } = currentNoteRecommendation(root, message);
  if (operation.id === 'dnextnote') {
    if (source.id !== noteContext?.id || source.text !== noteContext.text)
      throw Error('Open the current note again before deleting it.');
    const remove = () => notes.action({ action: 'delete', id: source.id, basis });
    if (!target) {
      remove();
      return { text: 'Deleted the current note. There is no next note.' };
    }
    await visit(target, remove);
    return { text: 'Deleted the current note and opened the next note discussion.' };
  }
  if (operation.id === 'delete') {
    notes.action({ action: 'delete', id: source.id, basis });
    return { text: 'Deleted the source note.' };
  }
  await visit(target);
  return { text: 'Opened the discussion for the selected note.' };
}
