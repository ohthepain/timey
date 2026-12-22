import { useState } from 'react';
import type { DesignVersion } from './DesignReview';
import type { ChatView, useProjectChatBridge } from './useProjectChatBridge';

type Approval = {
  id: string;
  versionId: string;
  rationale: string;
  scope: string;
  scopeDescription: string;
  unaffected: string;
  proposedImage?: string;
};
type Item = {
  id: string;
  title: string;
  criteria: string;
  selected: boolean;
  existingIssueId?: string;
  dependencies: string[];
  status?: string;
  issueId?: string;
  dependencyIssues?: string[];
  conflict?: { revision: string; content: string };
  error?: string;
};
type RelatedIssue = { id: string; title: string; excerpt?: string };
type Proposal = {
  relatedIssues?: RelatedIssue[];
  id: string;
  approvalId: string;
  revision: number;
  status: string;
  items: Item[];
  error?: string;
};
export type Handoff = { previousProposals?: Proposal[]; approvals?: Approval[]; proposal?: Proposal };
type Command = (command: string, payload: Record<string, unknown>) => Promise<void>;

function ImpactReview({ versions, version, run }: { versions: DesignVersion[]; version: DesignVersion; run: Command }) {
  const [scope, setScope] = useState('');
  const [rationale, reason] = useState('');
  const [scopeDescription, describe] = useState('');
  const [unaffected, except] = useState('');
  const [impactIds, view] = useState<string[]>([]);
  const sharedPages = new Set(versions.filter((v) => impactIds.includes(v.id)).map((v) => v.source.page));
  const impactRequired = ({ app: 2, context: 1 } as Record<string, number>)[scope] ?? 0;
  return (
    <details>
      <summary>Review for approval</summary>
      <p>
        {version.instructions} · {version.source.page} · {version.components?.join(', ')}
      </p>
      {!scope && <p>Which instances should change? Choose a scope before extending this change.</p>}
      <label>
        Change scope
        <select value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="">Choose scope</option>
          <option value="instance">This instance</option>
          <option value="context">Defined context</option>
          <option value="app">App-wide</option>
        </select>
      </label>
      <ImpactScreens
        version={version}
        versions={versions}
        required={impactRequired}
        mark={(id) => view((prev) => [...new Set([...prev, id])])}
      />
      <label>
        Agreed scope
        <input value={scopeDescription} onChange={(e) => describe(e.target.value)} />
      </label>
      <label>
        Unaffected cases
        <input value={unaffected} onChange={(e) => except(e.target.value)} />
      </label>
      <label>
        Approval rationale
        <textarea value={rationale} onChange={(e) => reason(e.target.value)} />
      </label>
      <button
        disabled={
          ![scope, scopeDescription, rationale, unaffected].every((value) => value.trim()) ||
          sharedPages.size < impactRequired
        }
        onClick={() =>
          void run('approve', { ids: [version.id], scope, scopeDescription, rationale, unaffected, impactIds })
        }
      >
        Approve design
      </button>
    </details>
  );
}

function ImpactScreens({
  version,
  versions,
  required: impactRequired,
  mark,
}: {
  version: DesignVersion;
  versions: DesignVersion[];
  required: number;
  mark: (id: string) => void;
}) {
  return (
    <>
      {' '}
      {impactRequired > 0 && (
        <p>
          Review {impactRequired} representative {impactRequired === 1 ? 'page' : 'pages'} containing the shared
          component.
        </p>
      )}
      {versions
        .filter(
          (v) => v.originalImage && !v.discarded && v.components?.some((name) => version.components?.includes(name))
        )
        .map((v) => (
          <details
            key={v.id}
            onToggle={(e) => {
              if (e.currentTarget.open) mark(v.id);
            }}
          >
            <summary>
              View affected screen · {v.components?.filter((name) => version.components?.includes(name)).join(', ')} ·{' '}
              {v.source.page} · {v.instructions}
            </summary>
            <img style={{ maxWidth: '100%' }} src={v.originalImage} alt={'Captured screen ' + v.source.page} />
          </details>
        ))}
    </>
  );
}
function blankItem(): Item {
  return { id: crypto.randomUUID(), title: '', criteria: '', selected: true, dependencies: [] };
}
function combine(items: Item[], source: Item, targetId: string): Item[] {
  const target = items.find((item) => item.id === targetId);
  if (!target) return items;
  return items
    .filter((item) => item.id !== source.id)
    .map((item) => {
      const merged =
        item.id === targetId
          ? {
              ...target,
              title: [target.title, source.title].join(' / '),
              criteria: [target.criteria, source.criteria].join('\n'),
              dependencies: [...target.dependencies, ...source.dependencies],
            }
          : item;
      return {
        ...merged,
        dependencies: [...new Set(merged.dependencies.map((dep) => (dep === source.id ? targetId : dep)))].filter(
          (dep) => dep !== merged.id
        ),
      };
    });
}

function EditProposal({ proposal, run }: { proposal: Proposal; run: Command }) {
  const [items, set] = useState(proposal.items);
  const change = (id: string, fields: Partial<Item>) =>
    set(items.map((item) => (item.id === id ? { ...item, ...fields } : item)));
  const payload = { proposalId: proposal.id, revision: proposal.revision };
  const dirty = JSON.stringify(items) !== JSON.stringify(proposal.items);
  return (
    <>
      {items.map((item, index) => (
        <fieldset key={item.id}>
          <legend>Proposal {index + 1}</legend>
          <label>
            <input
              type="checkbox"
              checked={item.selected}
              onChange={(e) => change(item.id, { selected: e.target.checked })}
            />
            Include proposal
          </label>
          <label>
            Issue title
            <input value={item.title} onChange={(e) => change(item.id, { title: e.target.value })} />
          </label>
          <label>
            Acceptance criteria
            <textarea value={item.criteria} onChange={(e) => change(item.id, { criteria: e.target.value })} />
          </label>
          <ExistingIssue
            item={item}
            issues={proposal.relatedIssues || []}
            choose={(id) => change(item.id, { existingIssueId: id })}
          />
          <label>
            Dependencies
            <select
              multiple
              value={item.dependencies}
              onChange={(e) => change(item.id, { dependencies: Array.from(e.target.selectedOptions, (o) => o.value) })}
            >
              {items
                .filter((other) => other.selected && other.id !== item.id)
                .map((other) => (
                  <option key={other.id} value={other.id}>
                    {other.title}
                  </option>
                ))}
            </select>
          </label>
          <button
            onClick={() =>
              set([
                ...items.slice(0, index + 1),
                {
                  ...blankItem(),
                  criteria: item.criteria,
                  dependencies: [...item.dependencies],
                },
                ...items.slice(index + 1),
              ])
            }
          >
            Split proposal
          </button>
          <label>
            Combine into
            <select value="" onChange={(e) => set(combine(items, item, e.target.value))}>
              <option value="">Choose proposal</option>
              {items
                .filter((other) => other.id !== item.id && other.existingIssueId === item.existingIssueId)
                .map((other) => (
                  <option key={other.id} value={other.id}>
                    {other.title}
                  </option>
                ))}
            </select>
          </label>
        </fieldset>
      ))}
      <button disabled={!dirty} onClick={() => void run('save-proposal', { ...payload, items })}>
        Save breakdown
      </button>
      <button onClick={() => void run('cancel-proposal', payload)}>Cancel handoff</button>
      <button disabled={dirty || !items.some((i) => i.selected)} onClick={() => void run('confirm-proposal', payload)}>
        Confirm reviewed changes
      </button>
    </>
  );
}
function Breakdown({ proposal, run }: { proposal: Proposal; run: Command }) {
  if (proposal.status === 'cancelled') return <p>Handoff cancelled.</p>;
  return (
    <section aria-label="Reviewed breakdown">
      <h4>Issue breakdown</h4>
      {proposal.error && <p role="alert">{proposal.error}</p>}
      {proposal.status === 'draft' ? (
        <EditProposal proposal={proposal} run={run} />
      ) : (
        <ReceiptList proposal={proposal} run={run} />
      )}
    </section>
  );
}
function ReceiptList({ proposal, run }: { proposal: Proposal; run: Command }) {
  const payload = { proposalId: proposal.id, revision: proposal.revision };
  return (
    <>
      {['completed', 'pending', 'uncertain'].map((status) => (
        <section key={status}>
          <h5>{status}</h5>
          {proposal.items
            .filter((i) => i.selected && (i.status || 'pending') === status)
            .map((i) => (
              <p key={i.id}>
                {i.title} {i.issueId} {i.error}{' '}
                {i.dependencyIssues?.length ? 'Depends on ' + i.dependencyIssues.join(', ') : ''}
              </p>
            ))}
        </section>
      ))}
      {proposal.items.map(
        ({ id, title, existingIssueId, criteria, conflict }) =>
          conflict && (
            <section key={id} aria-label="Review changed issue">
              <h5>{existingIssueId} changed</h5>
              <p>Review the current report before adding {title}.</p>
              <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '16rem', overflow: 'auto' }}>
                {conflict.content}
              </pre>
              <p>{criteria}</p>
              <button
                onClick={() =>
                  void run('confirm-update', { ...payload, itemId: id, reportRevision: conflict.revision })
                }
              >
                Confirm update to {existingIssueId}
              </button>
            </section>
          )
      )}
      {proposal.status !== 'completed' && proposal.status !== 'cancelled' && (
        <button onClick={() => void run('confirm-proposal', payload)}>
          {proposal.items.some((item) => item.conflict) ? 'Refresh reports and resume handoff' : 'Resume handoff'}
        </button>
      )}
    </>
  );
}

function canApprove(version: DesignVersion | undefined): version is DesignVersion {
  return Boolean(version?.html && !version.discarded);
}
function useDesignCommand(
  request: ReturnType<typeof useProjectChatBridge>['request'],
  setView: (view: ChatView) => void,
  onError: (message: string) => void
) {
  const [busy, setBusy] = useState(false);
  async function run(command: string, payload: Record<string, unknown>) {
    setBusy(true);
    try {
      setView(await request('design', { command, ...payload }));
    } catch (error) {
      onError(String(error));
    } finally {
      setBusy(false);
    }
  }
  return { busy, run };
}
export function DesignHandoff({
  view,
  selected,
  request,
  setView,
  onError,
}: {
  view: ChatView;
  selected?: DesignVersion;
  request: ReturnType<typeof useProjectChatBridge>['request'];
  setView: (v: ChatView) => void;
  onError: (v: string) => void;
}) {
  const { busy, run } = useDesignCommand(request, setView, onError);
  const design = view.design;
  if (!design) return null;
  return (
    <fieldset disabled={busy}>
      {canApprove(selected) && (
        <ImpactReview key={selected.id} version={selected} versions={design.versions} run={run} />
      )}
      <ApprovalHistory design={design} run={run} />
      {design.proposal && (
        <Breakdown key={design.proposal.id + '-' + design.proposal.revision} proposal={design.proposal} run={run} />
      )}
    </fieldset>
  );
}

function ApprovalHistory({ design, run }: { design: NonNullable<ChatView['design']>; run: Command }) {
  return (
    <>
      {' '}
      {design.approvals?.map((a) => (
        <details key={a.id} open>
          <summary>Approved · {design.versions.find((v) => v.id === a.versionId)?.instructions}</summary>
          <details>
            <summary>Review approved screens</summary>
            <ApprovalScreens approval={a} versions={design.versions} />
          </details>
          <p>{a.rationale}</p>
          <p>
            {a.scope} · {a.scopeDescription}
          </p>
          <p>Unaffected: {a.unaffected}</p>
          <button onClick={() => void run('prepare', { approvalId: a.id })}>Create issues</button>
        </details>
      ))}
      {design.previousProposals?.map((previous) => (
        <details key={previous.id}>
          <summary>Previous issue receipts · {previous.id}</summary>
          <p>Approved version · {design.approvals?.find((a) => a.id === previous.approvalId)?.versionId}</p>
          {previous.items
            .filter((i) => i.issueId)
            .map((i) => (
              <p key={i.id}>
                {i.title} · {i.issueId} {i.dependencyIssues?.join(', ')}
              </p>
            ))}
        </details>
      ))}
    </>
  );
}
function ApprovalScreens({ approval, versions }: { approval: Approval; versions: DesignVersion[] }) {
  const original = versions.find((v) => v.id === approval.versionId)?.originalImage;
  return (
    <>
      {original && <img style={{ maxWidth: '100%' }} src={original} alt="Original screen" />}
      {approval.proposedImage && (
        <img style={{ maxWidth: '100%' }} src={approval.proposedImage} alt="Approved prototype" />
      )}
    </>
  );
}

function ExistingIssue({ item, issues, choose }: { item: Item; issues: RelatedIssue[]; choose: (id: string) => void }) {
  const issue = issues.find((issue) => issue.id === item.existingIssueId);
  return (
    <>
      <label>
        Update existing issue ID
        <select value={item.existingIssueId || ''} onChange={(event) => choose(event.target.value)}>
          <option value="">Create a new issue</option>
          {issues.map((issue) => (
            <option key={issue.id} value={issue.id}>
              {issue.title} · {issue.id}
            </option>
          ))}
        </select>
      </label>
      {issue && <p>{issue.excerpt}</p>}
    </>
  );
}
