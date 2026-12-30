import { deliveryAttention } from './delivery-progress.mjs';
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
      const active = await store.list('boss/targets/', ({ value }) =>
        Object.values(value.deliveryGroups ?? {}).map((group) => deliveryExplanation(group, store.now()))
      );
      deliveries.push(...active.flat());
      return { deliveries: deliveries.sort((a, b) => String(b.admittedAt ?? '').localeCompare(a.admittedAt ?? '')) };
    }
    const targets = await store.list('boss/targets/', (row) => row);
    return await report(store, targets, params.has('history'));
  } catch {
    return failure('unavailable');
  }
}

async function report(store, targets, history) {
  if (!Array.isArray(targets)) return failure('indeterminate');
  const warnings = targets.map(targetWarnings).filter(Boolean);
  const tickets = await waitingTickets(store, targets);
  const attention = targets.flatMap(({ value }) => deliveryAttention(value, store.now(), tickets));
  if (!history) return { warnings, attention };
  const events = await store.list('boss/history/', ({ value }) => value);
  return { warnings, attention, events: events.sort((a, b) => a.at.localeCompare(b.at)) };
}

async function waitingTickets(store, targets) {
  const stalled = targets.some(({ value }) =>
    Object.values(value.deliveryGroups ?? {}).some((group) => group.measurement?.open)
  );
  if (!stalled) return [];
  return (await store.get('boss/run'))?.value.entries ?? [];
}
