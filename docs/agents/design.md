# Factory visual direction

The new-issue dialog establishes a direction for future factory surfaces, inspired
by the static product screens in [RedLink](https://ux-design-awards.com/winners/2026-2-redlink).
Use soft lavender canvases, white cards, vivid indigo primary actions and restrained
coral accents. Keep body text dark and secondary text readable. Color supports
written labels and must never carry status or authorization on its own.

Use generous spacing, rounded cards and a strong heading to make a focused task
inviting. Group related choices inside cards. Reserve gradients for introductory
areas; keep working surfaces quiet. Prefer one prominent action with a clearly
named secondary action. Keep keyboard focus visible, native form semantics,
44px button targets and a layout that fits small screens and scrolls vertically.

The new-issue dialog separates description, model, delivery choices and actions.
Save captures issues for later; Go saves and explicitly starts each captured issue.
The model selection applies to new issue work (including opt-in grilling), while
capture assessment uses the configured capture model. Merge off selects Full Stop;
Merge on selects Full Send with the existing protected Merge control and checks.
Grilling is discussion-first, so it disables Go; Save can start grilling.

Start failures retain the created issue and link to its status and Continue control.
They must not prompt users to create a duplicate. Existing strategy, review,
publication, merge and acceptance boundaries remain authoritative. This direction
is a starting point for future work, not a mandate to restyle unrelated screens.

## Approve and hand off a connected design

In Timey's Design mode, open the chosen version and review its affected screens.
Record the intended scope, unaffected cases and rationale. Approval pins the runnable
version and captures its proposed appearance. The original screen must already be
attached to that version. Approval needs Chrome on the Factory runner.

Choose **Create issues** to prepare the breakdown. Review each item's acceptance
criteria and dependencies, and select any existing issue to update. Save edits
before confirming. Cancellation leaves the issue queue untouched. Confirmation
retains the approval in the configured artifact store and creates the selected
issues idle. If storage or a write fails, reopen the same proposal and choose
**Resume handoff** to reconcile the saved request identifiers. If an existing issue changed,
review its current report and the proposed addition. **Refresh reports and
resume handoff** checks again without approving a conflict. **Confirm update**
applies the addition only to the revision you reviewed. Completed items stay
linked and confirmed proposals cannot be replaced or cancelled.

An authorized worker in the project checkout can retrieve the evidence named in
an issue with `node scripts/design-handoff.mjs <issue-report.md> <approved-version-id>`.
The command writes the verified JSON to standard output. It contains the original
capture, proposed screenshot, runnable HTML, prototype instructions and recorded
limitations. Cross-machine retrieval requires the configured artifact store to be
reachable from the worker.

## Edit and record prototypes

In **Design**, select a version and open its comparison. Choose **Edit elements**.
Click a heading, paragraph, list item, button or control and drag it or edit the
position, width, height, padding and margin in pixels. Edit the text of a leaf
element. Choose **Save new version** to retain the changes alongside the original.
Edits follow element positions in the prototype. Check them again after a structural change.

Choose **Dictate and point** in a browser with speech recognition. Click after the
word appears in the transcript. Finish dictation and check each number and target
before adding the references to your draft. Use **Speak latest reply** and
**Interrupt reply** to control playback.

Only **Record interaction** starts a recording. Stop it, set the first and last
steps and enter any text to mask. Replay the edited steps before attaching
`interaction.json`. Replay reconstructs text, colors and bounds for up to 80
visible controls and text elements per step. The clip holds up to 200 steps.
Ordinary interaction still saves the latest prototype state for reopening.

For multiple alternatives in one turn, set `TIMEY_DESIGN_CONCURRENCY` on the
Factory runner to a positive integer. The default is two simultaneous builds
per project session manager. Open a ready version while others run or stop
individual unfinished versions. Work already inside a build tool can finish
before cancellation takes effect. Factory discards its late result.

## Browse and share

Open **Designs** in Design mode. Filter by status and open a thumbnail to
select the conversation and latest ready version. Miniatures show the heading,
colors and actions. **Archive design** keeps history and issue receipts available.
Use **Restore design** to return it to its previous category.

In **Project guidelines**, edit examples, type, spacing, colors and component
choices. Save to include them in later design prompts for this project. Repeated
choices appear as suggestions. Only explicit approval adds a default. A specific
request can override it.

See [Share a design for review](design-sharing.md) for restricted demonstration
links and [Compare a delivery](design-delivery.md) for the issue-pinned Review workflow.
