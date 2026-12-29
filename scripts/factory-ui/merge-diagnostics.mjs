import { deliveryExplanation } from './delivery-explanation.mjs';
import { coordinationFailure, mergeWarnings } from './merge-ownership.mjs';
import { ensureProjectCoordination } from './stores/runtime.mjs';

function targetWarnings({ value }) {
  try {
    const { repository, branch } = value;
    const warnings = mergeWarnings(value);
    if (!warnings.length) return;
    return [repository + ' → ' + branch, ...warnings].join(' · ');
  } catch {
    return 'Merge coordination indeterminate for a damaged target record.';
  }
}

function failure(reason) {
  return { warnings: ['Merge coordination ' + reason + '. Admissions and writes suspended.'] };
}

export async function mergeDiagnostics(service, params) {
  try {
    const store = await ensureProjectCoordination(service);
    const reason = coordinationFailure(store);
    if (reason) return failure(reason);
    if (params.has('deliveries')) {
      const deliveries = await store.list('boss/deliveries/', ({ value }) => deliveryExplanation(value));
      return { deliveries: deliveries.sort((a, b) => String(b.admittedAt ?? '').localeCompare(a.admittedAt ?? '')) };
    }
    const warnings = await store.list('boss/targets/', targetWarnings);
    return await report(store, warnings, params.has('history'));
  } catch {
    return failure('unavailable');
  }
}

async function report(store, warnings, history) {
  if (!Array.isArray(warnings)) return failure('indeterminate');
  if (!history) return { warnings };
  const events = await store.list('boss/history/', ({ value }) => value);
  return { warnings, events: events.sort((a, b) => a.at.localeCompare(b.at)) };
}
