const dragAndDropScenarios = new Set(['Issue folders retain every issue and accept drags between folders']);

function browserScenarioSelected(name, args = process.argv) {
  const dragAndDrop = dragAndDropScenarios.has(name);
  return args.includes('--drag-and-drop') ? dragAndDrop : !dragAndDrop;
}

const proposalsCheck = 'Pending proposals can be approved or deleted after confirmation without starting work';

export const flowBrowserScenarioNames = {
  '--activity-indicators': 'Activity dots stay anchored and reflect actual work',
  '--chat-progress': 'Issue and project chats retain semantic progress',
  '--codex-block-feedback': 'Codex commands preserve readable Flow feedback and keep their detailed log',
  '--chat-context': 'Chat composers show current context and update their breakdown after compaction',
  '--automate-activity': 'Automate me dots follow each active response',
  '--issue-scrollbar': 'Issue flow scrollbar appears only while scrolling',
  '--issue-status-folders': 'Status pseudo-folders track project issues without moving them',
  '--folder-issue-progress': 'Folder issue spinners follow active work',
  '--folder-delete-selection': 'Folder deletion reviews the selection, explains blockers and rechecks on confirmation',
  '--github-issues': 'GitHub issue folders edit issues and review linked selections before moving them',
  '--inbox-group-drag': 'Inbox drag and drop attaches, transfers and detaches sub-issues',
  '--master-issues': 'Master issue hierarchy and badges across the workspace',
  '--manual-sub-issue-removal': 'Manual removal clears the sub-issue master links and badge',
  '--investigative-grouping': 'Master grouping keeps investigative and non-investigative issues separate',
  '--issue-annotations': 'Issue annotations retain history and drive badge filters and attention order',
  '--inbox-discuss': 'Project chat stays at the bottom and accepts prompts while work is paused',
  '--inbox-flow': 'Issue flow dates, statuses, folder ordering and block drag',
  '--inbox-execution-status': 'Inbox and opened issue share execution and delivery status',
  '--issue-discuss': 'Issue Discuss follows the selected issue and retains its own draft and response',
  '--issue-reopen': 'Closed and archived issues reopen in Issue Discuss and retain merged history',
  '--sequential-master': 'Sequential master saves its child order and pauses at the blocked child',
  '--issue-blocker-retries': 'Issue retries replace their matching blocker and keep Results current',
  '--project-night': 'Night Run saves and runs a reviewed cross-folder plan',
  '--project-app': 'The Factory App button configures, recognizes and starts the project server',
  '--project-issues': 'Closed issue selections archive together and issue links open the normal view',
  '--closure-review': 'Daily closure review retains independent reports through reopen and deletion',
  '--boss-batch-included-issues': 'Boss batch issue pages link to every recorded contribution',
  '--actions-menu': 'Actions menu lists two running Flow blocks',
  '--artifact-cleanup-actions': 'The header counts artifact cleanup alongside a running Flow block',
  '--action-list-toggle': 'The Flow action count opens and closes the shared Action list',
  '--merged-issue': 'Merged issues preserve history and expose only closure controls',
  '--manual-close': 'Manual Close remains discoverable after Merge and automatic closing needs no prompt',
  '--close-feature-proof': 'Close shows retained Work proof, Merge replay, and outstanding hosted proof',
  '--retro-report': 'Closed issue reports retain the Retro summary and open every follow-up',
  '--error-recovery': 'Rejected branch update errors can be dismissed',
  '--no-changes': 'Publication with no changes offers Cannot Reproduce closure',
  '--connection-recovery': 'Flow reconnects in place after a lost connection without replaying the click',
  '--merge-recovery': 'Pending local merges are visible and can be aborted',
  '--merge-repair-rounds': 'Merge repair rounds retain failed verification history across retries',
  '--drag-and-drop': 'Issue folders retain every issue and accept drags between folders',
  '--local-notes': 'Local notes capture and handoff preserve flow',
  '--float-note': 'Floating notes retain drafts and save to their original destination',
  '--sidebar-labels': 'Issues and Local notes use matching text styles',
  '--sidebar-scroll': 'Sidebar lists resize and scroll independently',
  '--home-closure-activity': 'Home shows closure totals and daily Factory processing time',
  '--project-home': 'Project home investigates selected branches and reviews Automate me skills',
  '--queue-header': 'The Factory header scrolls the numbered queue with accessible, persistent Boss batch outlines',
  '--workspace-header': 'Workspace tabs and details reclaim the breadcrumb space and still update automatically',
  '--project-navigation': 'The shared Factory header keeps every project tab and relocated control usable',
  '--server-heap': 'The Factory header refreshes live server heap usage and shows an unavailable reading',
  '--animation-frames': 'The shared browser page still runs normal animation frames',
  '--project-discuss': 'Project Discuss retains independent conversations, settings and explicit controls',
  '--project-discuss-folders': 'Project Discuss creates sibling folders and immediately accepts issues in each',
  '--boss-queue-messages': 'Boss queue replies identify the issue that received or is waiting for the merge slot',
  '--boss-batch-queues': 'Boss refreshes both queues for each batch as issues join, change status, and leave',
  '--boss-conversation': 'Boss greetings and both sides of each exchange survive reopening the chats',
  '--project-investigate': 'Investigate fills the workspace and restores the selected investigation after Discuss',
  '--pinned-chat-composer': 'Pinned chat composer retains its conversation across Factory navigation',
  '--discuss-ui-design': 'Project Discuss preserves prototype revisions and captures a requested issue idle',
  '--project-discuss-disposition': 'Discuss closes issues and confirms proposal deletion',
  '--asset-storage': 'Asset Storage lists project S3 artifacts and retained references in Settings',
  '--project-settings': 'Project Settings addressable pages preserve drafts, sources and explicit saves',
  '--boss-auto-restart': 'Factory settings and the Boss auto-restart banner show pending and blocked updates',
  '--project-settings-initialize': 'Project settings explain missing configuration and initialize it only on request',
  '--workspace-open': 'Opening the workspace starts no work and loads no skills',
  '--sidebar-markdown': 'The sidebar browses system Markdown and saves project Markdown on disk',
  '--ai-providers': 'Factory provider settings save enablement and quota warnings',
  '--native-agents': 'Native Flow approvals and questions retain their exact attempt',
  '--stores': 'Storage profiles preserve explicit destinations and perform checked moves without workspace updates',
  '--ai-text': 'AI text offers copy bro and caret-aware hovered dictation',
  '--investigation-reports': 'Investigation reports retain content, reading state and shared discussion',
  '--report-library': 'The report library keeps its selection controls directly above the report rows',
  '--investigation-flows': 'Investigations use ordinary flows and independent retained outputs',
  '--investigation-toolbar': 'Investigation controls remain above the graph',
  '--interface-state': 'Refresh preserves expanded activity, editor size, drafts and copied selection',
  '--stalled-flow-action': 'A missing Flow action response recovers the issue controls without resubmitting',
  '--investigation-followups': 'Completed investigations create reviewed follow-ups without another Retro',
  '--branch-repair': 'Branch repair progress survives reload and requires candidate approval',
  '--block-models': 'Block models preserve history and surface persistent blockers',
  '--block-skills': 'Block skill choices preserve defaults and offer missing-skill setup',
  '--block-deletion': 'Click-selected blocks support safe, confirmed Delete and Backspace removal',
  '--folder-settings': 'Folder settings inherit, repair, search and act on selected open or closed issues',
  '--folder-layout': 'Folder defaults reopen collapsed and sub-issues stay indented without dividers',
  '--folder-chat': 'Folder Chat opens the selected discussion and resizes beside usable folder contents',
  '--issue-results': 'Issue results appear below the banner without replacing playback status',
  '--human-input': 'Required PR review is visible and continues only after an explicit action',
  '--inbox-chat-reading': 'Inbox issue and block chat opening and live scrolling',
  '--inbox-details': 'Inbox playback and block Details render the requested controls',
  '--merge-settings': 'Request leaves merge checks to GitHub and the block palette hides Verify',
  '--live-verification': 'Investigate hands off a scoped Full Send verification',
  '--merge-target-update': 'Merge reconciles and publishes the issue before requesting GitHub readiness',
  '--request-save': 'Saving Your words releases issue controls while Request clarification runs',
  '--block-inspection':
    'Automatic refresh preserves drafts and the Codex popup resets history without moving the sidebar',
  '--storage-status': 'Storage startup and recovery messages follow confirmed availability',
  '--polling': 'Polling preserves expanded text and the Closed issues list',
  '--capture-folder-issue': 'Folder plus creates an issue directly in that folder and retains typed wording',
  '--starting-point-top': 'New issues open with Starting point flush with the viewport top',
  '--starting-point': 'Starting point lists every branch in date order, saves selection and survives polling',
  '--edit-destination': 'Issue title and Destination edits update the saved flow through its controls',
  '--graph-bounds': 'Graph bounds stay close to the first and last blocks at every viewport height',
  '--closed-destination': 'Closed issues open with Destination flush with the bottom, including short flows',
  '--reopen-or-archive': 'Closed issues can be reopened or archived from Flow',
  '--folder-workspace-grouping': 'The folder workspace reviews moves and creates a master without starting work',
  '--tab-source': 'Inspect and edit a tab source without starting work or losing an issue draft',
  '--inspector-resize': 'Inspector resizing persists, supports the keyboard and respects both column bounds',
  '--sidebar-issue-names': 'Numbered full issue names wrap and sidebar resizing survives reload',
  '--issue-nicknames': 'Issue tabs follow generated nicknames and retain edited nicknames through renames and reloads',
  '--save-request-route': 'Saving Your words retains derived fields and applies the new type default',
  '--flow-menu': 'The Flow menu saves and switches routes, and the wand rebuilds with results intact',
  '--add-parallel-block': 'Adding and saving a block retains the selected prompt mode and parallel lane',
  '--reorder-saved-blocks': 'Keyboard controls reorder saved blocks',
  '--block-reveal': 'Block clicks preserve visible cards and minimally reveal clipped cards',
  '--assign-folder': 'Folders can be created and assigned without running work',
  '--save-block-comment': 'Block comments remain attached after reload',
  '--work-markdown': 'Work Markdown reloads headings and lists without changing layout, drafts or actions',
  '--stop-work': 'Inspector Run guards drafts and switches to Stop during a run',
  '--retry-work': 'Retry retains both attempts and does not start the next block',
  '--reload-flow-history': 'Reload retains flow settings, comments, folder and attempt history',
  '--run-extra-work': 'Run beside the Work name starts exactly one block',
  '--update-worktree': 'Worktree menu opens the saved checkout and updates it from the remote target',
  '--publish-preview': 'Publish previews the exact description and refreshes it before any remote write',
  '--issue-playback': 'Issue Start and Resume respect No new actions and run Update Branch without confirmation',
  '--issue-header-close': 'The issue header closes with a reason and runs only Cleanup by default',
  '--manual-fixed-investigation': 'Manual Fixed accepts retained Flow investigation evidence after confirmed delivery',
  '--timers': 'Block timers reset for each attempt and stop at the last saved time after disconnect',
  '--proposals': proposalsCheck,
  '--delayed-delete': proposalsCheck,
};

const smokeSelectors = ['--workspace-open', '--capture-folder-issue'];

export const flowBrowserSmokeArgs = ['scripts/flow-browser.mjs', ...smokeSelectors];
export const flowBrowserSmokeCases = smokeSelectors.map((flag) => flowBrowserScenarioNames[flag]);

export const flowBrowserCiParts = new Set([
  '--ci-part=1',
  '--ci-part=1a',
  '--ci-part=1a-workspace',
  '--ci-part=1a-inbox',
  '--ci-part=1b',
  '--ci-part=2',
  '--ci-part=2a',
  '--ci-part=2b',
]);

export const flowBrowserOrderModifier = '--reverse-fixture-scenarios';

export function isFlowBrowserSelector(flag) {
  return Object.hasOwn(flowBrowserScenarioNames, flag);
}

export function flowBrowserScenarioSelected(name, args = process.argv) {
  const selected = args.filter(isFlowBrowserSelector);
  return (
    browserScenarioSelected(name, args) &&
    (selected.length === 0 || selected.some((flag) => flowBrowserScenarioNames[flag] === name))
  );
}
