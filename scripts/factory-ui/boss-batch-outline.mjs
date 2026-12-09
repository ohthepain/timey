import { randomInt } from 'node:crypto';
import { batchIssueTitle, queueBatchMembership } from './boss-batches.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { storeUnavailable } from './stores/availability.mjs';

const minChannelSum = 345;
const minChannelSpread = 41;
const minDistance = 64;
const maxDraws = 4096;

function linear(channel) {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance([red, green, blue]) {
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

// Match the queue surfaces in factory-header.css.
const minLuminance = 3 * (luminance([26, 32, 48]) + 0.05) - 0.05;
const maxLuminance = (luminance([255, 255, 255]) + 0.05) / 3 - 0.05;

function visibleOutline(color) {
  const sum = color.reduce((total, channel) => total + channel, 0);
  const spread = Math.max(...color) - Math.min(...color);
  const light = luminance(color);
  return sum >= minChannelSum && spread >= minChannelSpread && light >= minLuminance && light <= maxLuminance;
}

function separatedOutline([r, g, b], colors) {
  return colors.every(([red, green, blue]) => Math.hypot(red - r, green - g, blue - b) >= minDistance);
}

function distinctColor(colors) {
  for (let draw = 0; draw < maxDraws; draw++) {
    const color = [randomInt(256), randomInt(256), randomInt(256)];
    if (visibleOutline(color) && separatedOutline(color, colors)) return color;
  }
}

function visibleBatches(target, issues) {
  const members = queueBatchMembership(target);
  return new Map(issues.filter((issue) => members.has(issue.id)).map(({ id }) => [id, members.get(id)]));
}

function assignOutlines(target, issues) {
  const visible = visibleBatches(target, issues);
  const batches = [...new Set(visible.values())];
  const active = (target.batches ?? []).filter(({ closed }) => !closed);
  const colors = Array.from(new Set([...active, ...batches]), ({ outlineColor }) => outlineColor).filter(Boolean);
  for (const batch of batches.filter(({ outlineColor }) => !outlineColor)) {
    const color = distinctColor(colors);
    if (!color) break;
    batch.outlineColor = color;
    colors.push(color);
  }
  return visible;
}

function persistOutlines({ target, open, store, readOnly }) {
  const visible = visibleBatches(target, open);
  if (readOnly || [...visible.values()].every(({ outlineColor }) => outlineColor)) return visible;
  const boss = new BossDelivery(store, target.repository, target.branch);
  return boss
    .update((current) => assignOutlines(current, open))
    .catch((error) => {
      if (error.code === 'STORE_MIGRATING' || storeUnavailable(error)) return visible;
      throw error;
    });
}

export async function visibleQueueBatches({ target, visibleIssues, issues, store, readOnly }) {
  if (!target || !visibleIssues.length) return new Map();
  const open = visibleIssues.filter((issue) => !issue.closed);
  const visible = await persistOutlines({ target, open, store, readOnly });
  const titles = new Map(issues.map(({ id, title }) => [id, title]));
  return new Map(
    Array.from(visible, ([id, batch]) => [
      id,
      {
        name: titles.get(batch.issue) ?? batchIssueTitle(batch.id),
        color: batch.outlineColor && 'rgb(' + batch.outlineColor.join(', ') + ')',
      },
    ])
  );
}
