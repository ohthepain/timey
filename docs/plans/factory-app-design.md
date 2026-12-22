# Factory design in the running app

**Product specification · Approved 21 December 2026 · Timey first**

Open the app from Factory, draw a box around the controls you want to change,
describe the change and try it in place. Compare alternatives before deciding
whether to commission any work. Returning to Factory keeps the same conversation.

The [first milestone test](#first-milestone-test) defines the first usable
end-to-end release. This specification describes planned behavior. It extends the [existing prototype workflow](project-discuss.md#ui-design-conversations)
and follows the [project conversation decision](../adr/0027-keep-app-design-in-project-chat.md).

## Ownership and authority

The project owns each design. Record its creator and the actor behind each
decision when identity is available. Authorized Factory operators can open,
continue, duplicate, approve and archive designs under existing project permissions.
Keep read-only sessions read-only. External reviewers receive only the specific
review access described below.

| Action                    | Authorized result                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Comment on a screen       | Discuss or critique the captured context.                                                                          |
| Request a design change   | Generate an isolated prototype.                                                                                    |
| Approve a design          | Record the chosen version and reasons.                                                                             |
| Choose **Create issues**  | Prepare an editable proposal. Confirming creates the reviewed idle issues and applies explicitly selected updates. |
| Start an issue            | Run its configured Factory workflow under existing permissions.                                                    |
| Accept the implementation | Record human acceptance through the existing process.                                                              |

One explicit instruction may authorize multiple actions. Preserve their order,
scope and existing permissions. If the breakdown changes beyond the authorized
scope, present the changes for review. No selection, design approval, reviewer
preference or automated comparison alone starts implementation or accepts work.

## Delivery sequence

Deliver each stage independently. Stages 1 through 4 form the first complete
milestone. Later capabilities are part of the design, with delivery deferred.
Stages 1 through 4 build on one another in order. Stages 5, 6 and 7 each
depend on stage 4 and can proceed independently after the first milestone.

1. Connect Timey and provide persistent floating and popped-out Project Chat with dictation.
2. Add screen awareness, single and multiple references, drag selection and privacy controls.
3. Run isolated live prototypes with saved versions, comparison and iteration.
4. Approve a design, retain its evidence and hand off a reviewed issue breakdown.
5. Add direct manipulation, interaction recording, timed voice gestures and parallel alternatives.
6. Add the Designs gallery, sharing, collaboration and broader app integrations.
7. Compare delivered work against approved designs and support corrections.

## Connect an app

Detect the [app integration](../adr/0029-connect-factory-through-the-app.md)
and offer to configure it when missing. Support local development, staging
and production feedback. Identify the environment and revision. Run every
prototype in isolation, keeping production untouched.

The floating window follows its own tab. The popped-out window shows the
most recently active connected app tab unless pinned. Show the current page
and let one comment refer to selections from multiple pages.

### Integration responsibilities

| Part                      | Responsibility                                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| App integration           | Identify the connected page, environment, revision and components. Handle local interaction, capture, masking and shortcuts. |
| Project Chat              | Keep the active conversation, draft, screen references and submitted requests consistent across Factory and the app.         |
| Prototype workspace       | Load the selected project revision with isolated data and services. Retain versions independently of running processes.      |
| Issue and artifact stores | Save the approved evidence and record which issues reference it. Support retrieval from another authorized installation.     |

Opening a URL alone grants no Factory access. Check authorization on connection
and reconnection. If the tab leaves the connected app, stop capture. Never
substitute another page for a pinned or detached source. If the revision or a
component cannot be identified, indicate that uncertainty in the reference.

## Comment in context

### Window layouts

| Size      | Visible controls                                                                                                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Collapsed | Factory launcher, microphone and result indicator                                                                                                                |
| Compact   | Friendly page name, connection details, pop-out and collapse, screen thumbnail, reference chips, composer, selection, recording, dictation, attachments and Send |
| Expanded  | Compact controls plus conversation switcher, new chat, history, progress, preview cards, Open and Compare                                                        |

Show controls as their capabilities ship. The comparison view offers Original,
named alternatives, side by side, earlier versions and **Approve design**.

Keep Project Chat open when moving from Factory into the app. The person can
move, resize or collapse the floating window, or pop it out into a separate
window. Returning to Factory continues the same conversation.

Start compact with the composer and attachments. Expand to read the conversation
and review results, or collapse to a small control with dictation and a quiet
ready indicator. Remember size, position and preferred state. Support edge
snapping and a shortcut to hide or restore the window. Hide it during selection
and screen capture. Preserve viewport dimensions and leave focus where it is
when replies arrive.

Connected chat opens at the latest messages. Pause automatic scrolling
while reading earlier messages and keep the composer fixed. Handle questions,
design and delivery review in the same conversation without a mode switch.
Show comparison and handoff controls when versions exist and delivery review
after handoff. Keep issue creation explicit.

Support the configured hold-to-dictate shortcut throughout the connected app,
including while selecting. Release to insert editable text. A final spoken
“go” sends the nonempty prompt. Offer optional spoken replies and interruption.
During dictation, associate deliberate pointing gestures with spoken references
such as “move this here” and show numbered references in the transcript.

### Capture and privacy

Only authorized Factory users who launch the app through Factory or explicitly
connect an existing session see these controls. Disconnecting leaves the app
usable. Track the visible page and elements locally while connected. Show a
thumbnail in the composer and send screen context to the AI only with a
message.

Exclude passwords, credentials, tokens and hidden fields from shared context.
Obscure app-marked sensitive regions. Let the person preview what will be
shared, mask additional areas and temporarily disable screen awareness.

Apply masking before sharing or retaining screenshots, crops, recordings,
element text, URLs and metadata. Exclude secrets in URL parameters as well as
in form fields. If a region cannot be captured safely, omit it and explain
the omission. With awareness disabled, allow ordinary text chat without
automatic screen attachments.

When the person sends a comment, give Factory the visible screen, page URL,
element positions, scroll position, open menus and dialogs, current selections
and underlying components where available. Support whole-screen feedback,
selecting one element and dragging a box around several components. Show
selections as removable visual attachments in the composer.

Entering selection by button or keyboard shortcut captures the moment,
including temporary menus, hover states and dialogs. Overlay outlines on the
visible page and show the filtered image only when previewing or masking. Click one element or
drag a box, inspect the highlighted components and adjust membership.
Number selections so a person can say “Move ① below ②.” Resume normal
interaction after selection or Escape. Keep completed references tied to
the captured moment even after navigation.

**Record interaction** explicitly starts a short capture of actions and
screen changes. Let the person replay, trim and attach it. Leave recording
off during ordinary navigation.

## Try the change

Give a critique when asked for an opinion. When asked for ideas, propose
alternatives and offer to prototype them. A direct design change request
starts a prototype immediately. This revises the existing offer-first
workflow for direct requests in the planned experience.

Let the person switch between the original and a live app prototype using
the app's existing data and behavior. Keep experiments isolated from normal
app use. Support refining, combining and discarding alternatives in chat.

Support new components, navigation, animations and complete workflows with
simulated data as needed. Follow the [isolation decision](../adr/0028-isolate-live-app-prototypes.md)
even for actions such as deleting a record, sending mail or making a payment.

Offer instant switching and side-by-side comparison. Preserve equivalent page
and app state where possible. Allow discussion of each alternative and a return
to any earlier version without losing later work.

Use real project code in isolated workspaces, leaving original working files
alone. Choose the simplest faithful preview, from temporary styles to component
changes or a working flow with simulated services. Honor explicit requests for
a quick mockup or a fully functional prototype. Run requested alternatives in
parallel within project resource and provider settings. Show ongoing work and
allow discussion of each result as it becomes available.

Support direct manipulation, starting with moving and resizing elements,
adjusting spacing and editing text. Carry edits into the next version.

### Design scope and preferences

Identify shared components and distinguish a single instance, a defined context
and an app-wide change. Show representative affected screens before approval
of a shared change. Record the agreed scope and unaffected cases in the handoff.
When the requested scope is ambiguous, ask before extending the change elsewhere.

Consult editable project design guidelines, including approved examples,
typography, spacing, color and component choices. Suggest recurring preferences
for inclusion. Save a suggested guideline only after explicit agreement.

### When a prototype cannot run

Try the captured app state in isolation first. If that fails, use actual
components with safe sample data, then an interactive approximation based on
the capture, then a visual mockup. Label the achieved result, simulated behavior
and missing interactions. A static mockup cannot demonstrate a working control.
Never relax isolation to improve fidelity.

A failed revision keeps its diagnostics and leaves working and approved versions
available. Show repair progress and attempt repair automatically. If still
blocked, offer retry, revised instructions or abandonment. Preserve earlier
versions in every case.

## Work in the background

Bind each request to its submitted screen and state. Allow navigation, other
conversations, revised instructions, queued requests and stopping generation.
Notify the person when a result can be opened in its original context.

Show generating, running, suspended and failed states. Keep the original app
and actively reviewed alternatives available. Suspend inactive environments,
retaining code, state and screenshots for on-demand restoration. Honor resource
limits and provider quotas. Let the person stop all prototypes without losing work.

## Resume a conversation

Keep the conversation, drafts, screen references, design decisions and
prototype versions across browser restarts until explicitly deleted. Let
the person resume a prototype and warn when the underlying app has changed
materially.

Offer **Update to latest app** to create a new version, highlight conflicts
and show visual differences while preserving the original for comparison.

If Factory disconnects, leave the app usable, show the connection state and
preserve drafts and completed selections. Reconnect automatically when possible.
Reconcile submitted work before replaying any operation whose outcome is unclear.

**Duplicate design** and **Start from this version** allow independent exploration
from the current app, a prior version, an approved design or a delivered
implementation. Link to the origin and preserve its decisions and issues.

## Find and share designs

Show designs in a **Designs** gallery with thumbnails, alternatives, versions
and issue counts. Filter by Exploring, Approved, Issues created or Archived.
Opening a design restores its conversation, prototypes, decisions and linked issues.

Allow restricted, expiring, revocable review links for specific versions.
Reviewers can interact with safe demonstration data, select elements, draw
boxes, comment and express preferences between shared alternatives. Exclude
private app data, project conversations, underlying project source and issue controls.
Limit each review to explicitly shared versions. Revocation or expiry ends access.

## Create issues

Follow the [approved design decision](../adr/0030-pin-issues-to-approved-designs.md).
Retain the exact runnable version, original and proposed screenshots, code
changes, selected components, intended interactions, rationale, limitations
and simulated behavior. Further experiments leave existing issue references
unchanged unless the person explicitly updates them.

After the person chooses **Create issues**, propose a breakdown for review.
Include the original screen, approved prototype, rationale and acceptance
criteria for each relevant change. The person can leave the conversation
without creating any issues.

Group independently deliverable changes and show dependencies. Let the person
combine, split, edit or exclude proposals. Offer to update related existing
issues after review. Newly created issues stay idle until explicitly started.

At creation, [retain independent evidence](../adr/0031-retain-approved-designs-with-issues.md)
in the project's configured artifact storage so workers on other machines
can retrieve it after the conversation is archived or deleted. Unapproved
experiments can be deleted independently.

### Interrupted handoffs

Persist the reviewed breakdown and a stable request identifier for each item
before submitting it. Verify that the evidence is retrievable before reporting
success. Record the returned issue references and dependency links. If a write
is interrupted, check the original request and saved evidence, reuse confirmed
results and resume only missing work. Show completed, pending and uncertain
items separately. Never issue a fresh creation request for an unresolved item.
If storage is unavailable, retain the proposal for recovery and explain the gap.

## Implement and verify

Inspect prototype code for reuse, replace simulations and complete production
engineering and tests. Recreate the relevant states and compare appearance,
responsive layouts and interactions against the approved design. Attempt to
correct discrepancies and show remaining differences for human review.
The person retains final acceptance.

## Stage acceptance criteria

These are release tests to run as each stage ships. Record the tested revision,
environment, observed results and any limitations. Keep the human decision
separate from automated results.

### 1. Persistent window

- Open Timey from an active Project Chat and connect an existing session separately.
  Verify the same draft, history and replies in both views across navigation and reload.
- Resize, snap, collapse, hide, restore and pop out. Confirm unchanged viewport
  dimensions, remembered placement and uninterrupted typing when a reply arrives.
- Switch connected tabs and repeat with a pinned tab. Check the displayed source.
  Dictate from the app, test release to edit and final “go” to send once.
- Disconnect and reconnect during a draft. Check that unauthorized users cannot
  open controls or submit requests and ordinary app use continues.

### 2. Screen awareness

- Capture a whole screen, click one element and drag across several controls
  with a menu open. Adjust membership, remove a reference and combine numbered
  selections from two pages. Confirm the original menu survives in the capture
  and the floating window is absent.
- With test secrets in a URL, form and protected region, inspect the preview,
  submitted context and retained references. Verify automatic and manual masks
  and absence of secrets. Verify no unsolicited AI transmission during navigation
  and no automatic capture with awareness off.

### 3. Live prototypes

- Exercise critique, suggestions and a direct change request. Only the direct
  change starts generation without a further request. Produce two alternatives,
  compare them and combine features into a third. Sequential generation is
  sufficient for this milestone.
- Confirm isolated writes and simulated external actions with disposable test
  records and monitored service substitutes. Compare app data and working files
  before and after. Verify background navigation leaves submitted context intact.
- Force unavailable state, a failed build and a runtime error. Check fallback
  labels, diagnostics, repair options and continued access to the last working
  version. Suspend, restore and update against a changed revision without
  overwriting the old version.

### 4. Design approval and issue handoff

- Approve a shared change after viewing its impact. Create a subsequent variant
  and verify approval still targets the exact original version. Duplicate the
  design and verify independent history.
- Split, combine and exclude proposals. Check dependencies and review a related
  issue update. Cancel once and verify no writes. Confirm once and verify only
  the chosen changes, with new issues idle.
- Interrupt evidence storage and issue creation separately. Resume after restart.
  Verify one issue per confirmed new item, correct links and retrievable evidence
  from a second authorized worker after the originating chat is removed.

### 5. Visual editing and parallel work

- Move, resize, adjust spacing and edit text. Verify a new version reflects the
  edits and the previous version remains available. Point during dictation and
  check numbered references against the transcript. Interrupt a spoken reply.
- Record, trim, replay and attach an interaction. Verify ordinary use is unrecorded.
  Generate alternatives concurrently within configured limits, review the first
  while others run and stop unfinished work without losing completed versions.

### 6. Design management and sharing

- Filter the gallery, reopen an archived design and trace its decisions and issues.
  Suggest a recurring preference, decline it, then approve it and verify only the
  approved guideline affects a later prototype.
- Test a restricted review using demonstration data. Verify comments, selections
  and preferences work. Check denied access to other versions, private data,
  project source and controls, then test expiry and revocation.
- Connect a second web project using the reusable integration. Verify project
  boundaries and staging and production feedback with isolated previews.

### 7. Implementation verification

- Recreate the approved states at agreed viewport sizes. Introduce a layout
  discrepancy and a broken interaction. Verify both appear in the comparison,
  correction is attempted and remaining differences are presented for review.
- Confirm the comparison uses the issue's pinned version even after later design
  edits and that passing checks leave acceptance to the person.

## First milestone test

Run this walkthrough in Timey after stages 1–4. Use a disposable project and
test data for failure and deletion checks. The milestone requires the four
stage checks above and a working interactive result in this walkthrough.

1. **Open the app.** From Project Chat choose **App**. Confirm Timey opens
   with the same conversation in a compact floating window.
2. **Select the controls.** On Practice, drag a box around the transport
   controls. Check the highlighted components and captured appearance.
3. **Dictate the request.** Say “Make these controls more compact. Put
   everything in a single row and show me two alternatives. Go.” Continue
   using Timey while generation runs. Verify one submission and a notification
   when each result is ready.
4. **Compare and refine.** Switch between Original, A and B and operate the
   controls. Ask for “the layout from A, but keep the icons from B.” Try the
   resulting version and confirm A and B are still available.
5. **Resume.** Close and reopen the browser. Restore the conversation, original
   references, discussion and runnable versions.
6. **Approve.** Choose the combined version. Confirm its identity and rationale
   are saved. Verify no issue or implementation work has started.
7. **Hand off.** Review and edit the proposed breakdown. Confirm creation.
   Inspect each idle issue for the original appearance, approved prototype,
   behavior, scope, acceptance criteria, reusable changes and dependencies.
8. **Prove the boundaries.** Confirm unchanged original data and source,
   denied unauthorized access, masked sensitive context, recovery after a
   failed prototype and Factory restart, duplicate-free handoff recovery and
   independent evidence retrieval. Verify no implementation ran.

Keep the before and after observations, sanitized captures, selected version,
issue receipts and independent retrieval result with the milestone review.
