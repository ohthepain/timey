import { existsSync, readFileSync } from 'node:fs';

export function gitEvents(path) {
  if (!existsSync(path)) return [];
  const starts = new Map();
  const events = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const record = parseEvent(line);
    if (record) collect(record, starts, events);
  }
  return events;
}

function collect(record, starts, events) {
  const { event, sid, time, name, code } = record;
  if (event === 'start') {
    const start = { sid: starts.size + 1, event, time, command: 'git' };
    starts.set(sid, start);
    events.push(start);
    return;
  }
  const start = starts.get(sid);
  if (!start) return;
  if (event === 'cmd_name') start.command = name;
  else events.push({ sid: start.sid, event, time, code });
}

function parseEvent(line) {
  try {
    const record = JSON.parse(line);
    if (['start', 'cmd_name', 'exit'].includes(record.event)) return record;
  } catch {
    return null;
  }
}
