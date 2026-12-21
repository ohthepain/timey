import { useState } from 'react';
import { z } from 'zod';
import type { Handoff } from './DesignHandoff';

const image = z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
const notes = z.array(z.string());
const reportSchema = z.object({
  issueId: z.string(),
  approvalId: z.string(),
  versionId: z.string(),
  prototypeSimulations: notes,
  missing: notes,
  initial: notes,
  correction: z.string().trim().min(1),
  engineering: z.object({
    revision: z.string(),
    reuse: z.string(),
    replacements: z.string(),
    tests: z.string(),
    simulations: notes,
  }),
  rows: z
    .array(z.object({ state: z.string(), approved: image.optional(), delivered: image.optional(), differences: notes }))
    .min(1),
});
type Report = z.infer<typeof reportSchema>;

function pins(design: Handoff) {
  const proposals = [...(design.previousProposals || []), design.proposal];
  return proposals.flatMap((proposal) => {
    if (proposal?.status !== 'completed') return [];
    const approval = design.approvals?.find((entry) => entry.id === proposal.approvalId);
    if (!approval) return [];
    return proposal.items
      .filter((item) => item.issueId)
      .map((item) => ({
        issueId: item.issueId,
        approvalId: approval.id,
        versionId: approval.versionId,
        image: approval.proposedImage,
        title: item.title,
      }));
  });
}

function Pair({ row }: { row: Report['rows'][number] }) {
  return (
    <article>
      <strong>{row.state}</strong>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0,1fr))', gap: 8 }}>
        {(['approved', 'delivered'] as const).map((side) => (
          <div key={side}>
            {side === 'approved' ? 'Approved' : 'Delivered'}
            {row[side] ? (
              <a href={row[side]} download={side + '.png'}>
                <img style={{ width: '100%' }} src={row[side]} alt={side} />
              </a>
            ) : (
              <p>Missing evidence</p>
            )}
          </div>
        ))}
      </div>
      <p>
        {row.differences.join(' ') ||
          (row.approved && row.delivered ? 'No difference detected.' : 'Incomplete comparison.')}
      </p>
    </article>
  );
}

function limitations(items: string[]) {
  return items.join(', ') || 'None reported';
}

function Details({ report }: { report: Report }) {
  const { engineering } = report;
  return (
    <>
      {Object.entries({
        Delivery: engineering.revision,
        Reuse: engineering.reuse,
        Replacements: engineering.replacements,
        'Production tests': engineering.tests,
      }).map(([title, value]) => (
        <p key={title}>
          {title} · {value || 'Missing evidence'}
        </p>
      ))}
      <p>Prototype simulations · {limitations(report.prototypeSimulations)}</p>
      <p>Delivery simulations · {limitations(engineering.simulations)}</p>
      <p>Missing evidence · {limitations(report.missing)}</p>
      {report.initial.length > 0 && (
        <details>
          <summary>Initial differences</summary>
          {report.initial.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
        </details>
      )}
      <p>{report.correction}</p>
      {report.rows.map((row, i) => (
        <Pair key={i} row={row} />
      ))}
    </>
  );
}

type Pin = ReturnType<typeof pins>[number];
type Draft = (text: string) => void;

function Comparison({ pin, draft }: { pin: Pin; draft: Draft }) {
  const [report, setReport] = useState<Report>();
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  async function load(file: File) {
    setReport(undefined);
    try {
      const next = reportSchema.parse(JSON.parse(await file.text()));
      const identifiers = ['issueId', 'approvalId', 'versionId'] as const;
      if (!identifiers.every((key) => next[key] === pin[key])) throw Error('Wrong pin');
      setReport(next);
      setError('');
    } catch {
      setError('Choose a valid delivery report for this issue and approval.');
    }
  }
  function request() {
    const remaining = report?.rows.flatMap((row) => row.differences.map((diff) => row.state + ' · ' + diff)) || [];
    draft(
      ['Please correct ' + pin.issueId + ' against approved version ' + pin.versionId + '.', ...remaining, note].join(
        '\n'
      )
    );
    setNote('');
  }
  return (
    <section>
      <p>Approved version {pin.versionId}</p>
      {pin.image && (
        <details>
          <summary>Original approval</summary>
          <img style={{ width: '100%' }} src={pin.image} alt="Pinned approval" />
        </details>
      )}
      <label>
        Delivery report{' '}
        <input
          type="file"
          accept=".json"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void load(file);
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      {report ? <Details report={report} /> : <p>Delivery evidence unavailable. Load the worker’s comparison JSON.</p>}
      <label>
        Correction request
        <textarea value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <button disabled={!note.trim()} onClick={request}>
        Draft correction request
      </button>
      <p>Send the draft in Project Chat. Final acceptance is yours.</p>
    </section>
  );
}

export function DeliveryReview({ design, draft }: { design?: Handoff; draft: Draft }) {
  const choices = pins(design || {});
  const [key, select] = useState('');
  const id = (pin: Pin) => pin.issueId + '-' + pin.approvalId;
  const pin = choices.find((item) => id(item) === key) || choices[0];
  if (!pin) return <p>No completed design handoff in this conversation.</p>;
  return (
    <>
      <label>
        Review issue
        <select value={id(pin)} onChange={(e) => select(e.target.value)}>
          {choices.map((choice) => (
            <option key={id(choice)} value={id(choice)}>
              {choice.title} · {choice.issueId} · {choice.versionId}
            </option>
          ))}
        </select>
      </label>
      <Comparison key={id(pin)} pin={pin} draft={draft} />
    </>
  );
}
