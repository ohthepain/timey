import { cpus } from 'node:os';

function snapshot(read, at) {
  try {
    const cores = read();
    let busy = 0;
    let idle = 0;
    for (const { times } of cores) {
      busy += times.user + times.nice + times.sys + times.irq;
      idle += times.idle;
    }
    return { at, busy, idle, count: cores.length };
  } catch {
    return null;
  }
}

function comparable(before, after) {
  return after && before?.count === after.count && after.at - before.at <= 15000;
}

function utilization(before, after) {
  if (!comparable(before, after)) return null;
  const busy = after.busy - before.busy;
  const idle = after.idle - before.idle;
  if (Math.min(busy, idle) < 0 || busy + idle === 0) return null;
  return Math.round((100 * busy) / (busy + idle));
}

export function createCpuSampler(read = cpus, now = () => performance.now()) {
  let previous;
  let percent = null;
  return function sample() {
    const at = now();
    if (previous && at - previous.at < 1000) return percent;
    const current = snapshot(read, at);
    percent = utilization(previous, current);
    previous = current;
    return percent;
  };
}
