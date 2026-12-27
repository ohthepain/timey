import { z } from 'zod';
import { LocalNotes } from './local-notes.mjs';
import { readSavedReport } from './report-document.mjs';
import { requireThat } from './common.mjs';

const configure = z
  .object({ action: z.literal('configure'), folder: z.string(), merge: z.boolean(), previousFolder: z.string() })
  .strict();

const handoff = z
  .object({
    action: z.enum(['discuss', 'link']),
    id: z.uuid(),
    issueId: z
      .string()
      .regex(/^[\w-]+$/)
      .optional(),
    basis: z.string().optional(),
  })
  .strict();

export async function localNoteAction(service, value, discuss) {
  service.ownServer();
  const notes = new LocalNotes(service.root);
  if (value.action === 'configure') return notes.configure(configure.parse(value));
  if (!['discuss', 'link'].includes(value.action)) return notes.action(value);
  const input = handoff.parse(value);
  if (input.action === 'link') {
    requireThat(input.basis, 'Refresh local notes before linking the issue.');
    readSavedReport(service.root, input.issueId, 'open');
    notes.link(input.id, input.issueId, input.basis);
  }
  const conversation = await discuss().prepareNote(notes.get(input.id));
  return { ...notes.view(), conversationId: conversation.selected.id };
}

export async function captureNote(service, { note, requestId }, apply, discuss) {
  const notes = new LocalNotes(service.root);
  const { id, text } = z.object({ id: z.uuid(), text: z.string() }).parse(note);
  requireThat(requestId === id, 'Reuse the note identity for this capture.');
  const { basis } = notes.view();
  const source = notes.get(id);
  requireThat(source.text === text, 'Open the current note again before creating an issue.');
  if (source.issueId) return { issueId: source.issueId };
  const result = await apply();
  requireThat(result.issue?.id, 'This capture was deleted.');
  notes.link(id, result.issue.id, basis);
  await discuss().prepareNote(notes.get(id));
  return result;
}
