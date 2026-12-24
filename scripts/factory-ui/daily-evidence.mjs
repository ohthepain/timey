import { dirname, basename } from 'node:path';
import { InvestigationReports } from './investigation-reports.mjs';
import { closeRecordAttachmentReader } from './close-delivery-record.mjs';
import { proofJson, readProofAttachment } from './delivery-proof-revisions.mjs';
import { retainedEvidencePath } from './stores/evidence.mjs';
import { requiresTutorial, verifiedChecks, verifiedWalkthroughs } from './review-walkthrough.mjs';

export function reviewReports(root) {
  const reports = Map.groupBy(
    new InvestigationReports(root).list().filter((report) => report.contentVerified),
    (report) => report.source.issueId
  );
  return (entry) => {
    const report = reports.get(entry.issueId)?.find((item) => item.publishedAt <= entry.closedAt);
    if (report) return '/?projectTab=reports&report=' + encodeURIComponent(report.id);
  };
}

export function acceptedReview(root, issue, entry) {
  if (issue?.closure?.review_id !== entry.id) return;
  if (entry.reason !== 'fixed') return;
  return acceptedDelivery(root, issue, entry);
}

function acceptedDelivery(root, issue, entry) {
  const { evidence = [] } = Object(issue.accepted_result);
  const file = evidence.findLast((item) => basename(item.path) === 'merged-delivery.json');
  if (!file) return;
  const record = proofJson((ref) => readProofAttachment(root, ref), file).data;
  if (record?.kind === 'close-delivery') return archivedReview(root, file, record, entry.closedAt);
}

function archivedReview(root, file, record, at) {
  if (record.closure?.at !== at) return;
  const directory = dirname(retainedEvidencePath(root, file.path, file.sha256));
  const read = closeRecordAttachmentReader(directory, record, root);
  const proof = record.featureProof?.current;
  return {
    screens: verifiedWalkthroughs(read, proof),
    checks: verifiedChecks(proof),
    required: requiresTutorial(
      record.changedFiles,
      proof?.checks?.map((check) => check.command)
    ),
  };
}
