import { git, readJson, requireThat } from './common.mjs';
import { importedOperations, verifyOperationEvidence, confirmImportedDelivery } from './import-operations.mjs';

export function requireImportedReport(evidence, checkout, base) {
  if (!importedOperations(checkout)) return;
  const report = evidence.find(({ key }) => key === 'report');
  requireThat(report?.path, 'Verify the imported project before delivery.');
  checkReport(readJson(report.path), checkout, base);
}

function checkReport(summary, checkout, base) {
  requireThat(
    summary.revision === git(checkout, 'rev-parse', 'HEAD') &&
      summary.base === base &&
      summary.snapshot_tree === git(checkout, 'rev-parse', 'HEAD^{tree}'),
    'Project checks belong to another candidate or target.'
  );
  verifyOperationEvidence(summary);
}

export function confirmProjectMerge(root, result, { candidate, delivered }) {
  if (![process.env.FACTORY_IMPORT_ROOT, !result.batch, result.revision].every(Boolean)) return;
  requireThat(
    delivered?.commit === result.revision && delivered.tree === candidate.tree,
    'Confirm the delivered target tree before retiring reviewed settings.'
  );
  confirmImportedDelivery(root, result.revision, candidate.commit);
}
