import { issueUrl } from './issue-numbers.mjs';
import { nightPlanToolDefinitions } from './night-run-planner.mjs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, requireThat } from './common.mjs';
import { GitHubIssueFolders } from './github-issues.mjs';
import { requireIssueFolder } from './issue-folder-settings.mjs';
import { issueDecisionSettings, readQueue } from './data.mjs';
import { listIssueStorage, moveIssueStorage, readIssueStorageReport } from './issue-storage-actions.mjs';
import { issueTypes } from './flow-definitions.mjs';
import { requestData } from './flow-block-data.mjs';
import { LocalNotes, localNoteActionSchema } from './local-notes.mjs';
import { inheritedIssueCaptureProfile } from './stores/settings.mjs';
import { annotationToolSchema, annotationTool, annotationTools, issueAnnotations } from './issue-annotations.mjs';
import { retroReview, retroReviewSchema } from './retro-review.mjs';
import { discussIssueDecision } from './project-discuss-issue-decision.mjs';

const text = z.string().max(16000);
const folderRemovalTarget = z.union([
  z.object({ folder: z.string().trim().min(1).max(500) }).strict(),
  z.object({ userPath: z.string().trim().min(1).max(500) }).strict(),
]);

function folderRemovalSelection(target) {
  if ('userPath' in target) return { root: 'user', path: target.userPath };
  requireThat(target.folder !== '/user', 'Choose a folder inside user, not the user root.');
  return target;
}

const id = z
  .string()
  .regex(/^[\w-]+$/)
  .max(200);
function githubDestination(root, name, localOnly) {
  if (!name || localOnly) return;
  const folder = requireIssueFolder(root, name);
  if (Object.hasOwn(folder, 'githubRepository')) return folder;
}

function issueCreationTool(service, options, flows) {
  const prepare = (input) => options.prepareIssueCreation?.(input) ?? input;
  return {
    description:
      'Create an idle issue from a user-requested description. Start with a concise title on its own line and follow with structured Markdown. Preserve all requested behaviors, observable checks, diagnostic questions and constraints, including decisions or operations the person reserved. Pass the type when the person explicitly supplies it. With an omitted type, use the requested outcome and let Request refine the route. An implementation question can stay with a well-defined Bug or Feature. Offer Investigation if an unanswered question changes the scope or proof. Starting Work authorizes in-scope implementation. Set needsApproval only when explicitly requested. Use the named folder when specified. Storage defaults to the destination folder’s inherited profile. Pass a profile ID only for a requested override. Creation does not start work. Reuse the same UUID requestId when retrying local creation.' +
      (options.localOnly
        ? ' Only local issue creation is available.'
        : ' Check issues_list for the exact folder name. Publish to GitHub only when the user explicitly requests creation in that named GitHub-backed folder. No second confirmation is needed. Return the linked issue number. Report errors without retrying or falling back to local storage.'),
    schema: z
      .object({
        description: text.min(1),
        requestId: id.optional(),
        folder: text.optional(),
        storageProfile: z.string().min(1).max(100).optional(),
        type: text.optional(),
        needsApproval: z.boolean().optional(),
      })
      .strict(),
    path: '/api/flow-action',
    admission: (input) =>
      githubDestination(service.root, input.folder, options.localOnly) ? input : { action: 'capture' },
    run: async (input) => {
      const prepared = prepare(input);
      const destination = githubDestination(service.root, prepared.folder, options.localOnly);
      if (destination) return publishIssue(service, flows, destination, prepared.description);
      const capture = capturedIssue(prepared, options.reportContext?.());
      capture.storageProfile = prepared.storageProfile ?? inheritedIssueCaptureProfile(service);
      return issueCreationReceipt(await flows().capture({ ...capture, receiptOnly: true }), options.issueCreated);
    },
  };
}

async function publishIssue(service, flows, folder, description) {
  const [heading, ...lines] = description.trim().split('\n');
  const title = heading
    .replace(/^#+\s*/, '')
    .trim()
    .slice(0, 160);
  const body = lines.join('\n').trim() || description.trim();
  const publisher = (service.githubIssueFolders ??= new GitHubIssueFolders(service, { flows }));
  const {
    created: { number, url },
  } = await publisher.action({
    action: 'create',
    folder: folder.name,
    fields: { title, body },
  });
  return {
    action: 'created',
    status: 'accepted',
    repository: folder.githubRepository,
    number,
    url,
    link: `[#${number}](${url})`,
  };
}

function capturedIssue(input, report) {
  const requestId = input.requestId || randomUUID();
  if (!report) return { ...input, requestId };
  if (report.kind === 'linked-reports') return captureFromLinkedReports({ ...input, requestId }, report.reports);
  return {
    ...input,
    requestId,
    needsApproval: true,
    sourceIssue: report.source.issueId,
    sourceAttempt: report.source.attemptId,
    description:
      input.description + '\n\n## Source report\n' + report.reportId + '\nOutput attempt: ' + report.outputAttemptId,
  };
}
function captureFromLinkedReports(input, reports) {
  if (!reports.length) return input;
  const sources = reports.map(({ reportId, title, source, outputAttemptId }) => {
    const label = title.replace(/\s+/g, ' ').replace(/[\[\]\\]/g, '\\$&');
    return `- [${label}](/?projectTab=reports&report=${reportId}) · Investigation ${source.issueId}, run ${source.attemptId}, output ${outputAttemptId}`;
  });
  return {
    ...input,
    needsApproval: true,
    description: input.description + '\n\n## Source reports\n' + sources.join('\n'),
  };
}
const issueDecisionTarget = {
  issueId: id,
  reference: text.min(1),
  revision: z.number().int().nonnegative(),
  reportBasis: z.string().regex(/^[a-f0-9]{64}$/),
};
const homeActions = {
  project_investigation: {
    description:
      'Create, configure, discuss, run, retry or stop a project investigation when requested. Creation leaves an idle issue; running is separate. Query project_home for branches, folders and saved investigations. Do not subscribe to investigation progress.',
    schema: z
      .object({
        action: z.enum([
          'investigation-create',
          'investigation-save',
          'investigation-discuss',
          'investigation-run',
          'investigation-retry',
          'investigation-stop',
        ]),
        id: id.optional(),
        issueId: id.optional(),
        requestId: id.optional(),
        focus: text.optional(),
        branch: text.optional(),
        folder: text.optional(),
        issueFolder: text.optional(),
        prompt: text.optional(),
        instructions: text.optional(),
        message: text.optional(),
        reusable: z.boolean().optional(),
        revision: z.number().int().nonnegative().optional(),
      })
      .strict(),
  },
  project_automate_me: {
    description:
      'Run the project Automate me workflow, reply, retry, stop, preview a skill draft or apply the exact reviewed draft. Use only when requested. Apply requires explicit user review of the current draft and destination; preview never authorizes Apply or activation. No background session subscription.',
    schema: z
      .object({
        action: z.enum([
          'automate-start',
          'automate-message',
          'automate-retry',
          'automate-stop',
          'automate-preview',
          'automate-apply',
        ]),
        id: id.optional(),
        requestId: id.optional(),
        message: text.optional(),
        durationValue: z.number().positive().max(10000).optional(),
        durationUnit: z.enum(['days', 'weeks', 'months']).optional(),
        destination: z.enum(['project', 'personal']).optional(),
        name: text.optional(),
        content: z.string().max(100000).optional(),
        basis: text.optional(),
        activate: z.boolean().optional(),
      })
      .strict(),
  },
};

function prototypeTools(retainPrototypeFiles) {
  if (!retainPrototypeFiles) return {};
  return {
    discuss_prototype_files: {
      description:
        'Retain the files for a user-requested UI prototype in Project Discuss. Pass PNG screenshots and runnable HTML or ZIP paths relative to .cache/discuss-prototypes/. Returns stable download links for the saved version. Use these links in the conversation and in a later user-requested implementation issue.',
      schema: z.object({ paths: z.array(z.string().min(1).max(255)).min(1).max(8) }).strict(),
      path: '/api/project-discuss-action',
      run: ({ paths }) => retainPrototypeFiles(paths),
    },
  };
}

function nightPlanTools(run) {
  if (!run) return {};
  return Object.fromEntries(
    Object.entries(nightPlanToolDefinitions).map(([name, descriptor]) => [
      name,
      { ...descriptor, run: (input) => run(name, input) },
    ])
  );
}

export function createProjectDiscussTools(service, options = {}) {
  const home = () => options.home?.() || service.projectHome;
  const flows = () => options.flows?.() || service.flows;
  const registry = {
    ...nightPlanTools(options.nightPlan),
    ...(options.annotationActor && {
      issue_annotation: {
        description: annotationTool.description,
        schema: annotationToolSchema,
        path: '/api/issue-annotation',
        pauseSafe: true,
        run: (input) => annotationTools(service, options.annotationActor()).invoke(annotationTool.name, input),
      },
    }),
    local_notes: {
      description: 'Read this project’s private local notes and current edit basis. Reading starts no work.',
      schema: z.object({}).strict(),
      run: () => new LocalNotes(service.root).view(),
    },
    local_note: {
      description:
        'Capture a quick local note verbatim, or edit, complete, delete or move a requested note. Read local_notes before changes and pass its basis. Notes stay local; this creates no issue and starts no work.',
      schema: localNoteActionSchema,
      path: '/api/local-notes-action',
      pauseSafe: true,
      run: (input) => {
        options.beforeNoteChange?.(input);
        return new LocalNotes(service.root).action(input);
      },
    },
    project_home: {
      description:
        'Read current project Home configuration and saved investigations/Automate me sessions when needed for a user request. Reading starts no work. Returns current facts, not a subscription.',
      schema: z.object({}).strict(),
      run: () => home().view(),
    },
    issues_list: {
      description:
        'Query open, closed or archived issue metadata, or one issue control snapshot, when asked or required by a requested command. The open list includes folder names and githubRepository for GitHub-backed folders. Use acceptance for Fixed eligibility. Block statuses are raw history. A delivered issue needs no Merge retry. Use activeBlockers for current blockers. No issue transcripts or ongoing progress are imported.',
      schema: z
        .object({ location: z.enum(['open', 'closed', 'archive']).default('open'), issueId: id.optional() })
        .strict(),
      run: ({ location, issueId }) =>
        location === 'open'
          ? openIssueList(service, issueId, flows)
          : storedIssueList(service, location, issueId, flows),
    },
    retro_review: {
      description:
        'Read-only Retro review. Use one focus (issues excludes Investigation issues). Without groups, lists open candidates and wording across all folders. Identify semantic overlaps, then pass disjoint groups of overlapping issue IDs. Ranks by group size and returns at most five, selecting the newest eligible Retro proposal in each. Show the proposed changes and wait for explicit user authorization before using any issue mutation tools.',
      schema: retroReviewSchema,
      run: (input) => retroReview(service, flows(), input),
    },
    ...prototypeTools(options.retainPrototypeFiles),
    ...(options.closeIssue && {
      issue_dispose: {
        description:
          'Use only for an explicit request to close or permanently delete a named issue. Query issues_list for its current revision, reportBasis and closureReasons. Pass the exact issue reference the person named (full ID, #number or exact title). Ask if the target or configured closure reason is ambiguous. For close, pass the configured reason ID and preserve any details. If required child proof is outstanding, Close waits for the person to review and confirm the exception in Discuss. Closing a proposal offers a separate delete request. To delete a fully absorbed issue after closure (or an Investigation after direct Archive), archive it through Factory and use delete-archived with the fresh reportBasis from issues_list. Every deletion waits for the person to confirm the exact issue in Discuss. Report the actual result, including a recorded reason and link for closure, and do not start a flow or verification.',
        schema: z.discriminatedUnion('action', [
          z
            .object({
              ...issueDecisionTarget,
              action: z.literal('close'),
              resolution: id.optional(),
              details: z.string().max(4000).optional(),
              absorbed: z
                .literal(true)
                .optional()
                .describe(
                  'Only for an explicitly authorized Duplicate closure after full scope was folded into another issue.'
                ),
            })
            .strict(),
          z.object({ ...issueDecisionTarget, action: z.literal('delete') }).strict(),
          z
            .object({
              issueId: id,
              reference: text.min(1),
              reportBasis: issueDecisionTarget.reportBasis,
              action: z.literal('delete-archived'),
            })
            .strict(),
        ]),
        path: '/api/flow-action',
        run: (input) => discussIssueDecision(service, flows(), options, input),
      },
    }),
    issue_create: issueCreationTool(service, options, flows),
    issue_folder_create: {
      description:
        'Create a top-level Factory issue folder when the person explicitly asks for one. Pass its name without a path. The folder inherits project settings and is available for issue assignment immediately. Report the returned folder name.',
      schema: z.object({ name: z.string().trim().min(1).max(80) }).strict(),
      path: '/api/flow-action',
      run: async ({ name }) => {
        const { createdFolder } = await flows().action({ action: 'create-folder', name, topLevel: true });
        service.flowChanges?.notify('inbox');
        return { folder: createdFolder };
      },
    },
    issue_move_folder: {
      description:
        'Move an open, idle issue to a named issue folder when requested. Read issues_list for the current folders and query the issue for its revision. Moving folders keeps the issue’s saved storage destinations and starts no work.',
      schema: z.object({ issueId: id, revision: z.number().int().nonnegative(), folder: text.min(1) }).strict(),
      path: '/api/flow-action',
      run: async (input) => receipt(await flows().action({ ...input, action: 'folder' }), 'folder'),
    },
    folder_remove_preview: {
      description:
        'Check an explicitly named project folder before removal. Pass its exact sidebar issue-folder name, or its path relative to user/ for a regular project folder. Returns the existing removal checks and the basis required by folder_remove. Ask the person to identify the folder if its name is ambiguous.',
      schema: z.object({ target: folderRemovalTarget }).strict(),
      run: ({ target }) => flows().previewFolderDeletion(folderRemovalSelection(target)),
    },
    folder_remove: {
      description:
        'Move a project folder and its contents to Trash only when the person explicitly asks to remove that exact folder. First call folder_remove_preview for the same target and pass its current basis only if canDelete is true. Assigned Factory issues and the default folder are protected. A GitHub-backed folder is removed locally, and issues in its GitHub repository are unaffected. Report the actual result.',
      schema: z.object({ target: folderRemovalTarget, basis: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
      path: '/api/folder-delete',
      run: ({ target, basis }) => flows().deleteFolder({ ...folderRemovalSelection(target), basis }),
    },
    issue_group_preview: {
      description:
        'Prepare the combined request for a master issue from exact issue IDs in one named folder. Use issues_list to check the selected issues and their types first. If the user also asked to move them, confirm those moves succeeded before preparing the group. Returns the preview ID and wording. Starts no work.',
      schema: z.object({ folder: text.min(1), issueIds: z.array(id).min(2).max(50) }).strict(),
      path: '/api/flow-action',
      run: (input) => flows().action({ ...input, action: 'folder-group-preview' }),
    },
    issue_group_create: {
      description:
        'Create an idle master issue and attach the sub-issues from a current issue_group_preview when the user requested creation. Use the preview wording, preserving each issue’s scope and requested proof. Use a UUID requestId and reuse it for a retry. The master uses the sub-issues’ shared storage destinations.',
      schema: z.object({ previewId: id, wording: z.string().min(1).max(24000), requestId: id }).strict(),
      path: '/api/flow-action',
      run: async (input) => receipt(await flows().action({ ...input, action: 'folder-group-create' }), 'created'),
    },
    issue_edit: {
      description:
        'Edit only an open issue’s original prompt and/or issue type. Record design decisions as scope and constraints. Starting Work authorizes in-scope implementation; retain only specific decisions or operations the person reserved. Query issues_list for the issue ID and current revision first. Changing the original prompt reruns Request clarification; changing type applies that type’s default flow. This never starts issue work.',
      schema: z
        .object({
          action: z.literal('edit-request'),
          issueId: id,
          revision: z.number().int().nonnegative(),
          originalPrompt: text.min(1).max(24000).optional(),
          issueType: z.enum(issueTypes).optional(),
        })
        .strict()
        .refine((input) => input.originalPrompt !== undefined || input.issueType !== undefined, {
          message: 'Provide an original prompt or issue type to edit.',
        }),
      path: '/api/flow-action',
      run: async ({ action, issueId, revision, originalPrompt, issueType }) =>
        receipt(
          await flows().action({
            action,
            issueId,
            revision,
            ...(originalPrompt !== undefined ? { wording: originalPrompt } : {}),
            ...(issueType !== undefined ? { type: issueType } : {}),
          }),
          action
        ),
    },
    issue_control: {
      description:
        'Invoke an existing issue control when explicitly requested. To start or resume an issue’s planned route, query issues_list for its revision and use action play; the center-column control is labeled Start or Resume and runs the Request block before continuing the saved route through its existing guards. Use action start only for a specifically selected runnable non-Request block, with its blockId from issues_list. Never start the Request block directly. An accepted explicit start approves only that issue immediately, even when queued. Later approval, verification and ownership guards apply. Returns a command receipt; use the issue page for later progress. Never duplicate issue execution in this chat.',
      schema: z
        .object({
          action: z.enum(['play', 'pause', 'start', 'continue', 'stop', 'rename-issue', 'approve-issue']),
          issueId: id,
          revision: z.number().int().nonnegative(),
          blockId: id.optional(),
          title: text.optional(),
          previousTitle: text.optional(),
        })
        .strict(),
      path: '/api/flow-action',
      run: async (input) => {
        options.beforeIssueControl?.(input);
        return receipt(
          await flows().action(input, { manual: !options.remote, initialPlay: options.initialPlay }),
          input.action
        );
      },
    },
    issue_archive: {
      description:
        'Archive a requested list of issue numbers together, or archive/restore selected issue IDs, through existing storage controls. Pass the full requested issueNumbers array in one call; number resolution reads the registry once, without per-issue queries. For all closed issues, query issues_list once and pass its IDs. For explicitly authorized full Retro absorption only, include absorptions with each source issueId, revision, reportBasis, absorbed true and absorbing Retro targetId. Confirm Archive before Duplicate closure. No issue is closed or accepted by this operation.',
      schema: z
        .object({
          action: z.enum(['archive', 'restore']),
          issueIds: z.array(id).min(1).max(500).optional(),
          absorptions: z
            .array(
              z
                .object({
                  issueId: id,
                  targetId: id,
                  absorbed: z.literal(true),
                  revision: issueDecisionTarget.revision,
                  reportBasis: issueDecisionTarget.reportBasis,
                })
                .strict()
            )
            .min(1)
            .max(500)
            .optional(),
          issueNumbers: z.array(z.number().int().positive().safe()).min(1).max(500).optional(),
        })
        .strict()
        .refine(
          (input) => (input.issueIds === undefined) !== (input.issueNumbers === undefined),
          'Choose issue numbers or IDs.'
        ),
      path: '/api/issue-storage-move',
      run: (input) => moveIssueStorage(service, input, undefined, input.absorptions),
    },
  };
  for (const [name, descriptor] of Object.entries(homeActions))
    registry[name] = {
      ...descriptor,
      path: '/api/project-home-action',
      run: async (input) => {
        const result = await home().action({ ...input, requestId: input.requestId || randomUUID() });
        if (input.action.startsWith('investigation-')) return receipt(result, input.action);
        return result;
      },
    };

  return {
    definitions: Object.entries(registry).map(([name, descriptor]) => ({
      type: 'function',
      name,
      description: descriptor.description,
      inputSchema: z.toJSONSchema(descriptor.schema, { target: 'draft-7' }),
    })),
    async invoke(name, input) {
      requireThat(Object.hasOwn(registry, name), 'Choose a registered project tool.');
      const descriptor = registry[name];
      const parsed = descriptor.schema.parse(input);
      if (descriptor.path) await admitProjectToolMutation(service, options, descriptor, parsed);
      return descriptor.run(parsed);
    },
  };
}

async function admitProjectToolMutation(service, options, descriptor, input) {
  requireThat(!options.readOnly && service.reviewMode !== 'preview', 'Project preview cannot change the project.');
  service.ownServer();
  await options.admitMutation?.(descriptor.path, input);
  if (checksServerPause(descriptor, input))
    service.serverControl?.allow(descriptor.path, admissionInput(descriptor, input));
}

function admissionInput(descriptor, input) {
  return descriptor.admission?.(input) ?? input;
}

function checksServerPause(descriptor, input) {
  return !descriptor.pauseSafe && !['stop', 'pause', 'investigation-stop', 'automate-stop'].includes(input.action);
}

function storedIssueList(service, location, issueId, flows) {
  const result = listIssueStorage(service, location);
  if (!issueId) return result;
  const issues = result.issues
    .filter((issue) => issue.id === issueId)
    .map((issue) => ({
      ...issue,
      ...(location === 'archive' &&
        service.flows && {
          revision: flows().read(flows().selected(issueId)).revision,
          closureReasons: issueDecisionSettings(service.root).closureReasons,
        }),
      reportBasis: digest(readIssueStorageReport(service.root, issueId, location).content),
    }));
  return { issues };
}

function listedIssue(issue) {
  return {
    id: issue.id,
    title: issue.title,
    issueNumber: issue.issueNumber,
    state: issue.state,
    folderId: issue.folderId,
    url: issueUrl(issue),
  };
}

function issueRequestSummary(flow) {
  const { wording, fields } = requestData(flow);
  return { originalPrompt: wording || '', issueType: fields?.type || flow.routeType };
}

function issueControlSnapshot(issue, flow, { records, warning }, closureReasons) {
  return {
    ...listedIssue(issue),
    ...issueRequestSummary(flow),
    revision: flow.revision,
    reportBasis: digest(issue.content),
    closureReasons: closureReasons.filter(({ id }) => id !== 'fixed-by'),
    folder: flow.folder,
    annotations: records.filter(({ issueId }) => issueId === issue.id),
    annotationsWarning: warning,
    blocks: flow.blocks.map((block) => ({
      id: block.id,
      kind: block.kind,
      label: block.label,
      status: block.attempts.at(-1)?.status || 'ready',
    })),
  };
}

async function openIssueList(service, issueId, flows) {
  const { issues, issueFolders, closureReasons } = readQueue(service.root, { issueId });
  const folders = issueFolders.map(({ id, name, githubRepository }) => ({
    id,
    name,
    ...(githubRepository !== undefined && { githubRepository }),
  }));
  const workflow = flows();
  if (!issueId) {
    const rows = issues.map(listedIssue);
    await workflow.activityRows?.(rows, issues, (issue) => workflow.store.readForIssueList(issue));
    return { folders, issues: rows };
  }
  const annotations = await issueAnnotations(service).view(issues.map(({ id }) => id));
  const saved = new Map(issues.map((issue) => [issue.id, workflow.read(issue)]));
  const rows = issues.map((issue) => issueControlSnapshot(issue, saved.get(issue.id), annotations, closureReasons));
  await workflow.activityRows?.(rows, issues, (issue) => saved.get(issue.id));
  return {
    folders,
    issues: rows,
  };
}

async function issueCreationReceipt({ deleted, issue, ...result } = {}, created) {
  requireThat(!deleted, 'This issue creation was removed. Use a new request to create it again.');
  if (issue && !result.error) await created?.(issue.id);
  return receipt({ ...result, issue }, 'created');
}

function receipt(result, action) {
  const issueId = result?.issueId || result?.issue?.id || result?.session?.issueId;
  return {
    action,
    status: result?.error ? 'failed' : 'accepted',
    ...(issueId ? { issueId, url: issueUrl(result.issue, issueId) } : {}),
    ...(result?.session?.id ? { sessionId: result.session.id } : {}),
    ...(result?.error ? { error: result.error } : {}),
  };
}
