import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { issueUrl, savedIssueNumbers } from './issue-numbers.mjs';
import { requireLocalIssueFolder } from './issue-folder-settings.mjs';
import { requireThat } from './common.mjs';
import { currentNoteRecommendation, executeNoteRecommendation } from './discuss-recommendations.mjs';
import { LocalNotes } from './local-notes.mjs';
import { startNoteIssue } from './note-start.mjs';
import { createProjectDiscussTools } from './project-discuss-tools.mjs';

function requestedSteps(text) {
  const command = text
    .toLowerCase()
    .trim()
    .replace(/^please\s+/, '')
    .replace(/[.!]$/, '')
    .replace(/\n+/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/create (?:and|&) start (?:the |an )?issue(?: from (?:this|the) note)?/, 'create issue, start');
  const parts = command.split(/\s*(?:[,.;]|\band\b|&|\bthen\b)\s*/).filter(Boolean);
  const first = parts.shift();
  if (!/^(?:create (?:an? |the )?issue(?: from (?:this|the) note)?|turn this note into an issue)$/.test(first)) return;
  return followUpSteps(parts);
}
function navigationStep(step, match) {
  return step === 'navigate' ? match[1].slice(0, 4) : step;
}
function followUpSteps(parts) {
  const steps = ['create'];
  for (const [step, pattern] of [
    ['start', /^start(?: (?:it|(?:the )?issue))?$/],
    ['delete', /^delete(?: (?:this |the |source )?note)?$/],
    ['navigate', /^(?:(?:go|move) to |open )?(?:the )?(next|prev|previous)(?: note)?$/],
  ]) {
    const match = pattern.exec(parts[0]);
    if (!match) continue;
    steps.push(navigationStep(step, match));
    parts.shift();
  }
  if (!parts.length) return steps;
}

function typedTarget(root, noteId, steps) {
  const notes = new LocalNotes(root).read();
  const index = notes.findIndex((note) => note.id === noteId);
  requireThat(index >= 0, 'This local note no longer exists.');
  const offset = { next: 1, prev: -1 }[steps.at(-1)];
  if (!offset) return;
  const target = notes[index + offset];
  requireThat(target, 'There is no note in that direction.');
  return target.id;
}

export function typedConversion(session, text = '') {
  if (!session.noteContext || ['Design', 'Review'].includes(session.mode)) return;
  const steps = requestedSteps(text);
  if (!steps) return;
  const { id: noteId } = session.noteContext;
  return { id: steps.join('-'), noteId, steps };
}

export function conversionSnapshot(root, session, operation) {
  if (!operation?.steps?.includes('create')) return operation;
  const saved = session.noteConversion;
  if (sameDeletion(saved, operation)) return saved.operation;
  return snapshot(root, session, operation);
}
function sameDeletion(saved, operation) {
  return saved?.deleting && saved.steps.join() === operation.steps.join();
}
function snapshot(root, session, operation) {
  operation.targetId ??= typedTarget(root, operation.noteId, operation.steps);
  const { source, target } = currentNoteRecommendation(root, { recommendation: operation }, session.noteContext);
  return { ...operation, sourceText: source.text, targetText: target?.text };
}

function checkDestination(saved, operation) {
  if (![saved.operation?.targetId, operation.targetId, !saved.complete].every(Boolean)) return;
  requireThat(
    saved.operation.targetId === operation.targetId && saved.operation.targetText === operation.targetText,
    'The local note order changed. Review the original destination before continuing.'
  );
}

function recoverDeletion(notes, state) {
  if (!state.deleting) return false;
  const current = notes.read();
  if (current.some((note) => note.id === state.operation.noteId)) {
    requireThat(!state.deleted, 'The deleted note was replaced. Review the new note.');
    return false;
  }
  requireThat(
    current.map((note) => note.id).join() === state.deleting.join(),
    'Note order changed after deletion. Open the destination manually.'
  );
  return true;
}

export function noteIssueUrl(root, id) {
  return issueUrl({ id, issueNumber: savedIssueNumbers(root, [id])[id] });
}
function remainingSteps({ steps, start = {}, deleted }) {
  if (deleted) return 'Open the destination discussion.';
  if (steps.includes('start') && !start.attemptId) return 'Check Start admission before continuing.';
  return 'Check the note and its destination before continuing.';
}
function outcome(root, state) {
  const link = '[the issue](' + noteIssueUrl(root, state.issueId) + ')';
  return {
    text: [
      state.steps.includes('start') ? 'Factory accepted Start for ' + link + '.' : 'Linked ' + link + '.',
      state.deleted && 'Deleted the source note.',
      state.operation.targetId && 'Opened the selected discussion.',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

export async function convertNote(discuss, id, message, context, visit, turn) {
  const { service, options } = discuss;
  const { noteContext, noteConversion: saved = {} } = discuss.read(id);
  const operation = message.recommendation;
  const { steps, noteId, sourceText } = operation;
  const state = {
    ...saved,
    operation,
    steps,
    complete: false,
    startRequested: [saved.startRequested, steps.includes('start')].some(Boolean),
  };
  const persist = (patch) => {
    Object.assign(state, patch);
    discuss.change(id, (session) => {
      session.noteConversion = state;
    });
  };
  function active() {
    context.signal.throwIfAborted();
    const session = discuss.read(id);
    requireThat(!session.closedAt && session.activeMessageId === message.id, 'This note action is no longer active.');
    requireThat(session.noteContext.text === sourceText, 'The source note changed. Review it before continuing.');
  }
  const current = (checkTarget = true) =>
    currentNoteRecommendation(service.root, message, { id: noteId, text: sourceText }, checkTarget);
  const notes = new LocalNotes(service.root);
  async function resumeNavigation() {
    requireThat(saved.steps.join() === steps.join(), 'Retry the original action to finish navigation.');
    const target = () => {
      const note = notes.get(operation.targetId);
      requireThat(note.text === operation.targetText, 'The destination note changed.');
      return note;
    };
    persist({ deleted: true });
    if (operation.targetId)
      await visit(target(), () => {
        active();
        target();
        requireThat(recoverDeletion(notes, state), 'Check the deleted note.');
      });
    persist({ complete: true });
    return outcome(service.root, state);
  }
  function link(issueId) {
    requireThat(!state.issueId || state.issueId === issueId, 'The original issue changed.');
    persist({ issueId });
    const { source, basis } = current(false);
    requireThat(!source.issueId || source.issueId === issueId, 'The linked issue changed.');
    if (!source.issueId) notes.link(noteId, issueId, basis);
  }
  async function finish(issueId) {
    link(issueId);
    await discuss.prepareNote(notes.get(noteId));
    active();
    requireThat(current().source.issueId === issueId, 'The linked issue changed.');
    if (steps.includes('start'))
      await startNoteIssue(service, issueId, state.start, (start) => persist({ start }), context.signal, options);
    active();
    const navigate = (target, remove) =>
      visit(target, () => {
        active();
        remove();
      });
    await executeNoteRecommendation(service.root, message, navigate, noteContext, issueId, persist);
    persist({ complete: true });
    return outcome(service.root, state);
  }
  function prepareIssueCreation(input) {
    active();
    requireThat(
      !current().source.issueId && !state.input,
      'Issue creation is already recorded. Retry the original note request.'
    );
    if (input.folder) requireLocalIssueFolder(service.root, input.folder);
    const prepared = { ...input, requestId: noteId };
    persist({ input: prepared });
    return prepared;
  }
  function issueFlows() {
    return options.flows?.() || service.flows;
  }
  async function recoverCapture() {
    const flows = issueFlows();
    requireThat(
      existsSync(join(flows.store.directory, 'captures', noteId + '.json')),
      'Creation receipt unavailable. Check the issue list before retrying.'
    );
    const result = await createProjectDiscussTools(service, {
      ...options,
      localOnly: true,
      reportContext: () => message.reportContext,
    }).invoke('issue_create', state.input);
    requireThat(result.issueId && result.status === 'accepted', 'Could not verify the original issue.');
    return finish(result.issueId);
  }
  function validate() {
    active();
    requireThat(
      !saved.operation || saved.operation.sourceText === sourceText,
      'The source note changed. Review the original issue.'
    );
    checkDestination(saved, operation);
    requireThat(
      [!saved.startRequested, steps.includes('start'), steps.length === 1].some(Boolean),
      'Review the pending Start before deleting or leaving this note.'
    );
  }
  try {
    validate();
    if (recoverDeletion(notes, state)) return await resumeNavigation();
    const { source } = current();
    persist({});
    return await continueConversion(source);
  } catch (error) {
    if (!state.issueId) throw error;
    const blocked = Error(error.message, { cause: error });
    blocked.partialText =
      'Review [the issue](' +
      noteIssueUrl(service.root, state.issueId) +
      ') before retrying the remaining note steps. ' +
      remainingSteps(state);
    throw blocked;
  }

  function continueConversion(source) {
    if ([!state.issueId, state.input].every(Boolean)) return recoverCapture();
    const issueId = [state.issueId, noteContext.issueId, source.issueId].find(Boolean);
    if (issueId) {
      issueFlows().selected(issueId);
      return finish(issueId);
    }
    return requestCreation();
  }
  async function requestCreation() {
    let completion;
    const result = await turn({ prepareIssueCreation, issueCreated: (issueId) => (completion ??= finish(issueId)) });
    const confirmed = await completion;
    if (confirmed && steps.includes('start')) return { ...result, ...confirmed };
    return result;
  }
}
