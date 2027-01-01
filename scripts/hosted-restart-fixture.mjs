import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FactoryUI } from './factory-ui/service.mjs';

const file = (name) => join(process.env.FACTORY_WORKSPACE, name);
function record(event) {
  appendFileSync(file('events'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event }) + '\n');
}

Object.defineProperty(FactoryUI.prototype, 'serverControl', {
  configurable: true,
  set(control) {
    Object.defineProperty(this, 'serverControl', { value: control, writable: true });
    this.ownServer();
    record('owner');
    if (existsSync(file('fail'))) {
      unlinkSync(file('fail'));
      record('startup failure');
      process.exit(17);
    }
    setInterval(() => dispatch(this), 25);
  },
});

function dispatch(service) {
  if (!existsSync(file('job'))) return;
  try {
    service.serverControl.allowNewBlock();
  } catch (error) {
    if (error.code !== 'FACTORY_ADMISSION_PAUSED') throw error;
    if (!existsSync(file('waiting'))) appendFileSync(file('waiting'), String(process.pid));
    return;
  }
  unlinkSync(file('job'));
  void service.issueChats.runFactoryOperation(
    '20270101-restart',
    { kind: 'review', id: 'review:restart' },
    async () => {
      record('start');
      while (existsSync(file('hold'))) await delay(20);
      record('finish');
    }
  );
}
