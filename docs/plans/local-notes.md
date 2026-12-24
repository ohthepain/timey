# Local notes

The **Local notes** section in the Flow sidebar opens expanded with the notes
list and **＋ Note** visible. Select **＋ Note** or press Alt+N to open and focus
the inline editor. Select a note's first-sentence preview to open its full text
in the same editor. Enter adds a line. Select the **Save** checkmark or press
Cmd+Enter on Mac or Ctrl+Enter elsewhere to save the note and close the editor.
The editor keeps its outline while you write or move focus elsewhere. Drafts
autosave in the current browser tab. Reloading restores the draft and its outline.
The note list uses compact rows without dividing lines.

Choose **Float note** next to **Save** and **Cancel** to move the editor into a
floating window. The window opens at the width and twice the height of the
default sidebar editor, with room to adjust it to fit the viewport. Drag the
title bar to move the window and drag its resize handle to change its size.
The draft stays open as you navigate within the project. Choose **Dock note**
to return the editor to the sidebar on the current page.

The editor keeps one active draft. Press Escape or select the **Cancel** × to
discard it immediately. Opening a different note asks before discarding unsaved
changes. Decline to keep writing. Use the section's
caret to hide or show the sidebar list and docked editor while keeping the draft.
The quick-note button remains available while the section is collapsed.
Each note shows a completion checkbox, a Discuss button, a drag handle, an
issue icon, and a delete button. Drag the handle onto another note to move it
to that note's position. With the handle focused, press Alt+Up or Alt+Down to
move one position. The order persists across reloads. Click **×** to delete
a note immediately.

The bundled `local-note` skill uses the same store through project chat tools
or the installed `scripts/local-note.mjs` command. Capturing a note starts no
issue, model turn or workflow. Project chat can select the skill through its
existing slash composer.

## Ownership and storage

The installed project owns its notes. Git worktrees resolve to the primary
worktree, so branches and worktrees share `.local-notes/notes.json`. Other
projects have separate stores. Non-Git projects use their supplied root.
The folder is excluded locally through Git's exclude file before the first
write. Already tracked notes are rejected rather than silently untracked.

You can save a new note from any page in the project. If you opened its editor
on an issue page, the note stores that issue as its origin.

An exclusive write lock protects updates from concurrent CLI and server writers;
atomic file replacement protects the saved document. Edits require the current
content basis. A stale edit is rejected with its draft retained. A capture has a
stable ID for retries. Reads start no work and create no files.

## Discussion and issue creation

**Discuss** opens a retained project conversation for the note. It saves a context
message explaining which note is being discussed, without dispatching a provider
turn. The composer contains an editable suggested first prompt. Existing drafts
and responses in other project conversations are preserved. The provider receives
the note context when the person sends a prompt. Reopening a note reuses its
conversation; edited note text refreshes the retained context.

Send `/dnextnote` or choose **Delete & next** in a note discussion to delete its
note and open the next discussion in sidebar order. Both options require a next note.
Factory stops if the destination changes before navigation. The command
works only while discussing a current note and leaves any linked issue in place.

For an unlinked note, open its discussion and choose **Create issue** after
agreeing on the wording and scope. Creation uses the ordinary issue flow.
**Create issue & next** keeps the linked note and opens its neighbour.
Only combinations that say **delete** remove the note. Creation must succeed
before either deletion or navigation. If the order changes during creation,
Factory keeps the link and stops before moving to a different neighbour.
After creation, the note's
project conversation contains a response linking to the issue. When the note
is redundant, look for **Delete note** among the suggested prompts. A retained note shows the display number beside its issue icon. Click the icon
or number to open the linked issue.
Notes keep the stable issue ID as their stored link.

## Verification

`scripts/local-notes.check.mjs` exercises storage, worktree ownership, private
Git exclusion, stale edits and quiet discussion preparation with disposable data.
Run `node scripts/flow-browser.mjs --local-notes` to check capture, previews,
editing, completion, pointer and keyboard ordering across reloads, single-click
deletion, discussion, and issue handoff in the browser fixture.
Run `node scripts/flow-browser.mjs --float-note` to check the floating window's
dimensions, movement, resizing, docking, save destination, and cancellation.
Provider fixtures establish transport behavior without contacting a live model.
Human review remains useful for capture speed and layout taste.
