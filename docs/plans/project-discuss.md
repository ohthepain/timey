# Project Workspace: Home, Issues, Discuss, and Admin

The user confirmed shared understanding of the complete design and authorized
implementation on 2026-11-18 after the grill-with-docs session.

The Issues tab design was confirmed on 2026-11-19. That design confirmation
authorizes this documentation update; it does not authorize implementation.

## Confirmed decisions

- Factory shows the project controls and project tabs in a shared header above
  the workspace columns. Reports follows Discuss. At narrow widths the tabs
  wrap below the project controls and account. Home retains the activity statistics,
  improvement operations, and saved-session navigation.
  The Issues tab and its relationship to folder views are defined in the
  [Project Issues tab design](project-issues.md).
- Discuss provides project conversations about the project as a whole, distinct
  from the queue-focused Coordinator conversation and individual issue conversations.
- Discuss can inspect and edit project files and carry out explicitly requested
  project operations within existing approval and issue-ownership rules.
- Project file work happens directly in the current working folder, like Codex.
  Do not create a separate checkout or branch for each project conversation.
- Discuss controls issues through their existing operations. It does not change
  issue handling, participate in issue execution, or receive ongoing issue input.
  The earlier proposal to report issue progress back into Discuss was rejected.
- Issues created from Discuss describe the agreed future work and its acceptance
  criteria. Instructions to create only and leave the issue idle apply to the
  creation operation and stay in the conversation and receipt. Saved descriptions
  retain product constraints and specific decisions or operations reserved for
  the person. Starting Work authorizes implementation within the saved scope.
- Discuss uses the destination folder’s inherited Issue storage profile for new
  issues unless the person specifies a profile. It can move idle issues to an
  existing folder and create an idle master issue from a grouping preview. Moving
  folders preserves saved storage. A master uses the sub-issues’ shared Issue
  and Artifact stores.
- Show saved project chats as tabs connected to the active chat panel. The **+**
  at the left opens a new project chat. Note and issue discussions stay out of
  the tab strip and retain their own entry points. Retain each chat's history,
  drafts, model, effort, and selected skills. A new chat receives the running
  server’s current tool definitions on its first message.
- Factory chat transcripts use the same right-aligned grey box for each user
  message, including the Automate me interview.
- Model, effort, and skill changes apply to subsequent messages. Running and
  already-queued messages retain the settings submitted with them.
- Hover over a chat message to see **Copy message** in its heading. Tap a
  message in Project Discuss or an issue chat to open its actions. **Copy**
  copies the message text. For an assistant reply, **Explain simply** uses the
  Bro skill to restate that reply in place, and **Show original** restores it.
- The composer’s Dictate tooltip shows the configured shortcuts on hover and
  keyboard focus. On macOS, it uses the Option, Command, and Control key names.
- Voice input is dictation into editable composer text. A final spoken word "go"
  is an explicit send command. Remove it and submit the remaining prompt
  automatically, unless that prompt is empty or whitespace only. A "go" in the
  middle of the dictation does not send. Otherwise the person chooses when to
  send. Live spoken conversation is outside the initial scope.
- Retain the transcribed text and discard the dictation recording after
  transcription. On dictation failure, preserve the existing draft and offer
  retry or typing.
- The initial feature checklist includes Markdown and code rendering, copyable
  responses, file and image attachments, visible tool activity, live responses,
  Stop, queued messages, steering, model and effort controls, and skill selection.
- Keep copies of attachments as sent, so later changes to the original files do
  not alter conversation history. Attachments can be previewed and removed before
  sending.
- Offer suggested prompts. Tab accepts a suggestion into real editable composer
  text. Acceptance is separate from sending the message.
- Suggestions appear as faint text in an empty composer. Typing dismisses the
  suggestion. Tab accepts without sending; Enter sends accepted or typed text.
  When the skill picker is open, its keyboard controls take precedence.
- Each completed response offers one suggested next prompt based on that
  conversation. Generate it alongside the response, without separate background
  work. The person can accept it with Tab, type something else, or ignore it.
- Project Discuss and chats opened from local notes also offer buttons based on
  the latest completed reply. **Prototype** sends a request to build the specific
  UI change discussed once it is clear enough to prototype. **Yes to all** sends
  `Yes to all` when the assistant is waiting on multiple questions that can all
  meaningfully be answered yes. Both buttons send immediately through chat, where
  existing approval controls apply.
- Switching tabs, changing conversations, or refreshing leaves existing responses
  running. Restore history and the draft on return. Only explicit Stop interrupts
  a chat response; issue operations remain independent.
- Type `/` to search for a skill. Choosing a result inserts its slash command
  into the editable draft. Sending the draft includes the skills whose commands
  are still present. Choosing a result alone starts no operation.
- Home operations become real reusable project skills, available in other chats
  for that project. Cover complete workflows, including configuring and running
  investigations and reviewing and applying Automate me drafts.
- Skill-invoked operations reuse the guarded operations behind the existing
  buttons, preserving their approval requirements and saved outcomes. In particular,
  investigation creation remains separate from running it, and Automate me retains
  explicit review and Apply.

## Chat and issue separation

Issue execution stays owned by the existing issue workflow. Discuss is a user
control surface for existing operations. No issue transcripts, background progress,
or completion events are automatically fed into the project conversation, and
there is no chat-side issue orchestration or mirrored issue state.

An issue command returns its direct factual result, such as started, archived,
or an error, with relevant links. Subsequent issue activity stays in the issue
interface. Discuss can query issue information when explicitly requested or needed
to fulfill a command, such as identifying closed issues before archiving them.
These ordinary query results do not import issue conversations or establish
ongoing updates.

Chat message editing and retries are independent of issue execution.
Stop pauses the queue and keeps the partial reply. A failed reply also pauses
the queue and keeps its error. Once either reply settles, sending a new message
runs it once with the current settings, then runs older queued messages in order.
Opening or refreshing the chat leaves the queue paused. Resume runs the queue
without replaying the previous message. Retry repeats the selected message with
its original settings.

A server shutdown during a response requires explicit recovery. If the turn
settled during shutdown, use Resume or Retry. If the saved turn is still marked
active, use Retry to reconcile it before queued work can run.

If Codex refuses to reopen a saved conversation because it already has a writer,
Discuss shows the lock and identifies the ChatGPT desktop app when Factory can
verify that it holds the lock. Factory retries reopening the same conversation
for about 90 seconds before asking for an explicit Retry. Stop cancels the wait.
After reopening, Discuss normally requires an idle thread. If Codex reports
a system error, Discuss checks that the latest turn matches the saved turn ID,
failed with an error and has no pending work or decisions. Send a new message
to continue on that thread. Retry can resend a message rejected before it
started. Once a retry reaches Codex, Retry on the original rejection or a
later attempt cannot run that request again, even if the turn failed. Send
a new message to request more work.

## Review retros

The Home shortcut creates a new chat with an unsent draft. Edit its focus to
review Investigations. Each review covers one issue type focus across every
project issue folder.

The read-only `retro_review` tool returns open issues in that focus. Discuss
reads their scope and groups issues that share work. The tool ranks those groups
by their number of overlaps and returns up to five. From each group it selects
the newest idle issue awaiting approval in **Retro items** or the older **Retro**
folder. When groups have the same number of overlaps, the newest selected issue
ranks first.

Discuss presents the shortlist and proposed edits, closures, deletions, and
approvals. Revise the proposal before authorizing changes. Discuss folds the
agreed scope into the shortlisted issues and edits partially absorbed issues to
keep their remaining scope open. It preserves the wording of fully absorbed
issues and closes them as Duplicate before archiving them. Investigations use
direct Archive. Factory asks you to confirm permanent deletion separately. Factory
approval makes the agreed shortlisted issues eligible to start.

## Message editing and retries

- Queued messages can be edited or removed before execution. An explicit save can
  change their text, attachments, model, effort, and skills. Editing a queued
  message leaves any active response running. If the queue entry starts or is
  removed during the edit, the composer keeps the text as a draft for a new message.
- Edit on a sent message copies it to the composer. Sending the revision creates
  a new follow-up message and preserves the original history. Editing does not
  undo file changes or completed commands, and creates no history branches.
- Retry requests another response in the same conversation using the original
  message's model, effort, and skills. Retain interrupted responses and recorded
  tool results, with previous attempts inspectable. Issue operations retain their
  existing behavior.
- Each conversation has one active response. Retry waits until that response
  finishes or the user explicitly stops it. Queue editing, Steer, and copying
  earlier messages into the composer remain available during execution.

## Existing foundations

The issue chat supplies retained history, live output, Stop, queued message
editing/removal, steering, and native skill inputs. Its composer can discover
installed skills; live refresh needs extension. Model and effort are supported by
the transport but need controls independent of issue execution settings.

Voice capture, transcription, attachment submission, and richer message rendering
need new support. Existing Coordinator conversations have a narrower queue-selection
purpose and do not grant project-wide execution authority. Existing Automate me
sessions are deliberately limited to drafting reviewed skill changes.

## Clarification and automatic selection

- A top-level **Clarification skill** dropdown chooses the grilling skill used
  whenever a request remains ambiguous after checking available facts. This is
  an ordinary skill invocation, with no special looping mechanism or autonomous
  extra turns. The skill asks questions and waits for the person's answers.
- **No Grilling** is the default for new conversations and invokes no clarification
  skill. Existing conversations retain their saved choice.
- Available choices include **Grill Me** (`grill-me`), **Grill with Docs**
  (`grill-with-docs`), and **Grilling** (`grilling`). Retain the selected choice
  for the conversation until changed. Clear requests proceed directly.
- Automatically choose applicable registered tools and skills according to their
  registered selection and invocation rules. The explicitly selected clarification
  skill takes precedence for ambiguity. Actual calls appear in tool activity,
  and existing operation approval requirements remain in force.
- Preserve the distinction between a user-selected skill and implicit model
  selection. Explicit-only skills can be selected in the dropdown; they are not
  eligible for unrestricted implicit selection. Current discovery needs to retain
  authoritative invocation policy rather than discarding it.
- A skill supplies instructions; a callable project action supplies an executable
  operation. Register guarded project operations separately and expose reusable
  skills that use them. Do not treat skill instructions alone as callable tools
  or as enforcement of operation rules.

### UI design conversations

The bundled `ui-design` skill applies to UI-change requests and page feedback in
Project Discuss. Enter `/ui-design` to invoke it explicitly. It uses the existing
chat, the configured clarification setting, and the available skills.

In connected Project Chat, an opinion request gets a critique and a
request for ideas gets alternatives and an offer to prototype them. A direct
change starts a version from the submitted page and revision. Select versions
in Project Chat to compare, refine or combine them. The preview identifies its
fidelity, simulated actions and missing interactions.

For downloadable prototypes in ordinary Project Discuss, the first offer appears in the reply. A prototype starts after the person asks
for one or accepts the offer. Use `discuss_prototype_files` to retain each
prototype version’s PNG screenshots and runnable HTML or ZIP in the conversation.
The links point to Factory’s retained copies. Editing the staging files leaves
the previous links intact. A design approval records the selected links and
reasoning in chat. An explicit handoff creates the implementation issue through
the existing idle capture operation. The issue report links to the selected
version. Prototype downloads are local to the Factory project that retained
them.

When composer suggestions are available, extend the skill to append an optional
`timey-recommendations` JSON block after the visible offer. Use
`{"recommendations":[{"label":"Prototype","prompt":"Prototype the drawer and inline alternatives."}]}`
for a concrete prototype decision. Use `Refine scope` for a specific open
question or the available critique skill’s name for a page review. Each prompt
should express the choice in the person’s voice when they submit it. The
reply must still carry the offer and wait for an explicit response.

Run `node scripts/flow-browser.mjs --discuss-ui-design` for the local scenario.
Scripted provider decisions drive the existing Discuss transport, retention tool,
issue capture, report, and prototype downloads. To evaluate live model routing,
use a disposable project with no composer suggestions or Impeccable. Try a
specific existing-pattern change, an unclear goal, explicit skill invocation on
an open visual choice, and a critique. Decline an offered prototype, then request
it and refine it over two more turns. Approve the design, check the issue list,
then explicitly ask for an issue. Open its report, follow the retained links, and
verify that Work is idle.

## Implementation shape

On 2026-11-21, the user requested the same chat UI and spoken send behavior
throughout the app while reviewing report discussion. The planned
[shared chat UI](investigation-reports.md#shared-chat-ui-and-behavior) reuses the
message view, composer, and send behavior while preserving each conversation's
history and ownership. This is a design requirement, not a completed refactor.

ProjectDiscuss owns project conversation records, queued messages, attachment
copies, and explicit turn controls. It shares the low-level Codex transport,
model settings and skill composer with existing chats. It does not reuse the
issue scheduler or create a synthetic issue to hold project conversation state.

The authenticated local HTTP interface exposes snapshots, explicit actions and
retained attachment downloads. The provider binds native dynamic tools to the
existing guarded project and issue operations. Navigation reads saved state;
it starts no work and does not stop an active response.

Two architectural sketches were compared: an independent project owner and an
extracted generic conversation journal. The independent owner is the base because
it keeps issue behavior unchanged and avoids introducing a generic abstraction
with only one production caller. Both sketches agreed on low-level transport
reuse and a separate guarded tool registry; the second sketch's per-message
settings snapshots and explicit recovery checks are included. The default arena
models and cross-family judge are unavailable in this environment, so two parent
model design seats were compared by the implementing agent.

## User acceptance scenario

The user withdrew the earlier instruction to archive closed issues directly.
Leave those issues unarchived for a live test of Discuss: request archiving all
closed issues through the new chat, inspect its action and outcome, and verify
the resulting Closed and Archive views. This records a future user-directed test,
not permission to archive them during development or automated verification.

## Implementation verification

The implementation passes 16 focused project-conversation/provider/tool checks,
76 existing chat/server-control/Home checks, and the focused Discuss and existing
Home browser scenarios. The native Codex smoke check called the real registered
project tool in a disposable folder and returned its fixture-only project name.
The saved-base step audit passed; Fallow was skipped under the local default.

Browser checks inject dictation responses, rather than using a real microphone.
Actual dictation uses browser speech recognition and requires browser support and
microphone permission. Unsupported browsers retain normal text input and explain
why dictation is unavailable. Real closed issues have not been archived; the
user's live Discuss archive test remains a separate acceptance step.

## Skill setup

The shared `createSkillSelect` control in `scripts/factory-ui/skill-select.js`
checks every listed skill against discovery and inserts **Set up skills** into
the dropdown when any are absent. Missing skill choices are disabled. Entries
with `kind: skill` declare their skill name; entries with `kind: value` are
ordinary choices with no skill dependency. **No Grilling** uses `kind: value`
and appears last, after any setup action.

Each project declares its own required skill sets in `user/skills/requirements.json`.
Each entry contains `name`, optional `source` (the installation URL), and `skills`
(the required skill names). This project registers pstack and Matt Pocock's
collection. Other projects can use different sources or declare project-owned
skills without a source URL. No configuration means no required collections. Setup
readiness is scoped to the skill options in this control, rather than unrelated
skills elsewhere in those collections.

Selecting Set up skills restores the saved selection and sends a visible
installation request in the selected chat (or creates a chat if needed), using
No Grilling and no selected skills. It preserves the composer draft and uses
normal queue and permission controls. Opening Discuss starts no installation.
Use Refresh skills afterward to update the control.

Factory supplies its own `skill-installer` in
`factory/system/skills/skill-installer/SKILL.md`. It installs complete skill
folders into the active project's `user/skills`, using the current project’s configured installation sources. Factory-owned skills take precedence over host
Codex skills with the same name, so setup does not depend on a personal Codex
installation or install into its private directory.

Selected Factory and Project skill instructions are included as text in the
actual turn, with their source path for resolving supporting resources. Native
Codex skill discovery does not know about the factory's custom directories;
passing only a native skill reference can silently omit these instructions.
Host-owned skills retain native skill inputs.

Required skill names are minimum readiness checks, not a filter on installing a
requested collection. Copy the full requested collection, including named skill
dependencies. Discuss translates vendor Skill-tool calls into reading the named
project skill file; it exposes those dependency paths separately from the
implicitly invocable catalogue.

The live Discuss installation test installed all 39 Matt Pocock skill folders
from revision `abeeaf95660ba9e8b7c753eb38f441ca707a8823`. An independent
comparison found no missing or changed upstream files. The first attempt copied
only two wrapper skills; the retained chat records that failure and the explicit
request that completed the collection.

Chat grilling options now come from `factory/system/chat/grilling.md`, with
additive project `user/chat/grilling.md` and personal Markdown extensions. The
shared selector keeps No Grilling last and offers Add skill to open the project
extension. Block selectors use their existing Markdown Skill lists and user
extensions; the separate block-skills JSON configuration has been removed.

## Connect Project Chat to Timey

Sign in with a [Factory-enabled Timey account](../../AUTH_SETUP.md#factory-link-in-timey).
Project Chat and the account menu share the signed-in session’s Factory discovery result.
Opening the menu retries discovery for both controls if Factory was unavailable at sign-in.
Local discovery verifies the running instance for this checkout, including
its current port. Refocus Timey after starting Factory. Hosted Timey uses
the configured HTTPS Factory origin. Hosted Factory defaults to the Timey
origin from `BETTER_AUTH_URL` when the App settings have not been saved.
Change the App URL in Factory settings to target another trusted instance.

An explicit `VITE_FACTORY_ORIGIN` still takes precedence for builds pinned
to a specific integration. Leave it unset for automatic discovery.
`VITE_FACTORY_ENVIRONMENT` and `VITE_FACTORY_REVISION` are optional public
build metadata for the deployment label and revision. The build falls back to
`GITHUB_SHA` or the current Git commit. Open **Connection details** to inspect
the masked page path, environment and build revision.

Select a conversation in **Discuss**. On any Factory tab, choose **Open app with chat**
next to **App** in the header. The header shows the connection status. For a local app with
a configured command, Factory checks readiness, starts the app if needed and
waits for it before opening the page. Concurrent opens share a startup. Hosted
apps and URL-only integrations open directly. Reconnecting to an existing tab
never runs a command. To use a tab you
already have open, choose **Connect Project Chat** in Timey, select the chat in
Factory and choose **Connect existing Timey tab**. Keep the Factory tab open
while working. Factory checks the configured app origin and authorizes the
connection through its operator session. Timey can recover the saved draft
when the operator reconnects.

### Design skills

Use **Chat** beside Factory settings to open the floating Project Chat on any
Factory workspace. The window stays open across navigation and reloads in that tab.
Choose **Chat** again to close it. The window uses a project conversation even
when you are looking at an issue. Use Shift-click to remove a component from
a selection. The selection toolbar shows a count.

Project Discuss and connected apps use the same four Factory skills. Start a
message with `/audit`, `/ref-rebuild`, `/clarity-pass` or `/accessibility`.
The same commands accept a dollar sign, for example `$audit`. Suggestions
appear when the draft is empty or while typing a command prefix. Describe the task in ordinary language for
implicit selection when allowed.
Explicit choices travel with the message through the queue. In Discuss, shortcuts
that need more context insert the command so you can add the reference or audience.
Existing reply recommendations take priority over design shortcuts.

Open **Settings → Skills** to edit the project’s request templates, instructions
and suggestion conditions. Save after disabling a skill or restoring its defaults.
Project overrides live in `user/factory-preferences.json`. **Add design skill**
creates a project-owned `user/skills/<command>/SKILL.md`. The template can
include `{target}`. The reference form also supplies `{reference}`, `{brand}`
and `{cta}`. The audience form supplies `{audience}`. Templates are visible to
connected apps. Keep private information out of them.

The floating window shows up to four applicable shortcuts and puts additional
choices under **More skills**. The last user-selected design skill can prioritize
follow-ups using comma-separated commands in `metadata.design-next`. Its other
metadata fields are `design-label`, `design-request`, `design-context`
(always, page, selection, prototype or manual) and `design-input`
(none, audience or reference). The Markdown body supplies the instructions.

### Suggested prompts in Timey

An empty message box offers shortcuts scoped to selected components, a selected
prototype, the visible page or the project when screen awareness is off.
**Audit** sends a prioritized UX and conversion review request immediately
and disappears when components are selected. **Accessibility** immediately
requests a mobile and desktop review, including form behaviour and any checks
that still need verification. Both include the current attachments.

**Clarity Pass** asks for the target audience. **Ref Rebuild** accepts a
reference URL or an image already attached with the paperclip. Optionally
specify a brand and primary call to action. **Send request** submits through
the same conversation. The URL is passed as text. Supply a screenshot when
the provider cannot inspect the site. Cancel leaves the draft untouched.

### Share the visible page

Drag the Factory title bar to move the window. Drag its top-left corner to
resize it while keeping the bottom-right corner fixed.

Expand Factory to read the latest messages. Scroll up to pause following
replies and choose **↓ Latest** to catch up. The composer stays available.
Ask questions, request a prototype and review a delivery in one conversation.
Use the prototype controls to compare versions and explicitly approve a handoff.

Click the thumbnail beside **Screen awareness** in the floating Factory chat
to inspect the current screen preview. Factory displays the PNG locally.

Choose **Select** or press **Alt+S**. The window steps aside and the app
remains visible under the selection outlines. Click a component or drag over
several. Shift-click to adjust the group. **Preview sharing** shows the
filtered capture. Choose **Mask area** and drag to hide more content.
Expand **Shared context** to inspect the page and component details.

Choose **Add reference** or press Escape with components selected to keep
the numbered group. Adding an empty selection attaches the whole screen.
**Cancel** discards the current selection. Click a reference chip to remove
it. References keep their page, number and screenshot across navigation,
follow-up messages and reloads in the same conversation. Removing the last
reference resumes automatic previews of the current page.

Sending from compact chat automatically expands the window to show the
conversation. Suggested prompts stay directly above the input. Three dots
bounce while a response is pending and stay still with reduced motion.

**Send** shares saved references or, when there are none, the current
preview. Factory receives an image and a component description per screen.
Factory and connected apps reconstruct visible text, icons and score notation.
This includes issue titles, conversations and errors. The preview excludes
form values, detected credentials, general media, URL parameters and dynamic
path values. Mark private regions with
`data-factory-sensitive`. The chat window itself is excluded. Turn off
**Screen awareness** to clear references and send text without a capture.
In a detached chat following another tab, use that tab’s composer for capture.
If a pinned tab leaves Timey, the detached
composer stays unavailable until the tab returns, you pin a connected page or
you choose **Unpin tab** to follow the most recently active connected tab.
Your draft stays with the conversation.

Suggested follow-ups use the same screen settings as typed messages.
If a suggestion expires, edit the prompt or send a new message. Factory keeps
the references and shows the rejection. When delivery is uncertain, **Retry**
checks the conversation for the original message before sending it again.
Opening the conversation checks history without resending a saved request.

## Connect another web app

Set the project's App URL to a trusted deployment. From the Factory checkout,
build a script for that exact pair of origins and the deployed revision.

```sh
node scripts/design-integration.mjs https://factory.example.org https://staging.example.org staging REVISION factory-chat.js
```

Load the generated script with a deferred script tag in the app. Build a separate
copy with the production origin, `production` and the production revision for a
production deployment. Select a Factory conversation and choose **Open app with chat** in the header.
The script waits for a probe from the configured Factory opener. Factory displays
the connected origin and environment or offers setup instructions if detection fails.
Keep the opener relationship intact. Browsers that isolate the two windows cannot connect.

Only connect apps trusted with operator chat content. Reviewers use the separate
[review site](../agents/design-sharing.md). A preview runs in an opaque sandbox
with simulated services. Unrecognized components use the generated approximation.
