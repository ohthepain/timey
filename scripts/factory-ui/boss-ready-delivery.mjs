import { assertStoreState, inputDigest } from './stores/coordination.mjs';
import { withRecordPayloads } from './stores/providers/record-payloads.mjs';

export function deliveryTargetKey({ repository, branch }) {
  return 'boss/targets/' + inputDigest({ repository: repository.toLowerCase(), branch });
}

export async function deliveryGrantChecks(store, ticket) {
  const key = deliveryTargetKey(ticket.delivery);
  const { revision = null, value: target = {} } = (await store.get(key)) ?? {};
  const { deliveries = [] } = target;
  const entry = deliveries.find((item) => item.ticketId === ticket.id);
  if (entry && !target.deliveryGroups[entry.groupId].pr) return;
  return [{ key, revision }];
}

function available(ticket, boss) {
  return [
    ticket.kind === 'route',
    ticket.runnerId === boss.store.runnerId || ticket.delivery?.candidate.checkpoint,
    ticket.state === 'queued',
    !ticket.owner,
    ticket.dependencies === undefined,
    ticket.delivery && deliveryTargetKey(ticket.delivery) === boss.key,
  ].every(Boolean);
}

function checkedEntry(boss, ticket) {
  return withRecordPayloads(() => readReadyEntry(boss, ticket));
}

async function readReadyEntry(boss, ticket) {
  const {
    issueId: issue,
    blockId,
    title,
    runnerId: runner,
    requestedAt: queuedAt,
    id: ticketId,
    delivery: { candidate },
  } = ticket;
  const keys = ['claims/', 'flows/', 'catalog/'].map((prefix) => prefix + issue);
  const reads = await boss.store.getMany(keys);
  if (reads[0]) return;
  await boss.checkReady(ticket);
  return {
    entry: {
      issue,
      title,
      blockId,
      runner,
      queuedAt,
      candidate,
      ticketId,
      playbackGeneration: ticket.playbackGeneration,
      attempt: candidate.workAttempt,
      state: 'waiting',
    },
    checks: keys.map((key, i) => ({ key, revision: reads[i]?.revision ?? null })),
  };
}

export function eligibleTickets(boss, target, tickets) {
  const { deliveries = [], deliveryArchive = {} } = target;
  const known = new Set(deliveries.map((entry) => entry.issue));
  return tickets.filter(
    (ticket) =>
      !known.has(ticket.issueId) &&
      available(ticket, boss) &&
      !deliveryArchive[inputDigest([ticket.issueId, ticket.delivery.candidate.commit])]
  );
}
export async function readyEntries(boss, target, tickets, limit) {
  const ready = [];
  for (const ticket of eligibleTickets(boss, target, tickets)) {
    if (ready.length >= limit) break;

    const item = await checkedEntry(boss, ticket).catch(() => undefined);
    if (item) ready.push(item);
  }
  return ready;
}

function sameTicket(boss, ticket, entry) {
  return ticket && available(ticket, boss) && inputDigest(ticket.delivery.candidate) === inputDigest(entry.candidate);
}

export async function requireQueuedMembers(boss, target, group, tickets) {
  const pending = target.deliveries.filter(
    (entry) => entry.ticketId && entry.groupId === group.id && group.members.includes(entry.issue)
  );
  for (const entry of pending) {
    const ticket = tickets.find((item) => item.id === entry.ticketId);
    const valid = sameTicket(boss, ticket, entry);
    assertStoreState(
      valid && (await checkedEntry(boss, ticket)),
      'BOSS_NOT_OWNER',
      'Shared delivery eligibility changed for ' + entry.issue + '.'
    );
  }
}
