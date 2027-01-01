import assert from 'node:assert/strict';
import { appendFileSync, existsSync, unlinkSync, readFileSync } from 'node:fs';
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
    const prior =
      existsSync(file('events')) && JSON.parse(readFileSync(file('events'), 'utf8').trim().split('\n').at(-1));
    if (prior) assert.throws(() => process.kill(prior.pid, 0), { code: 'ESRCH' });
    this.ownServer();
    record('owner');
    if (prior) observeStartup(control);
    setInterval(() => dispatch(this), 25);
  },
});

function observeStartup(control) {
  const request = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const response = await request(url, options);
    if (!String(url).endsWith('/api/health')) return response;
    globalThis.fetch = request;
    assert.equal(response.status, 204);
    assert.equal((await request(url)).status, 503);
    assert.throws(() => control.allowNewBlock(), { code: 'FACTORY_ADMISSION_PAUSED' });
    record('listener paused');
    if (existsSync(file('fail'))) {
      unlinkSync(file('fail'));
      record('startup failure');
      return new Response(null, { status: 204, headers: { 'x-factory-instance': 'wrong' } });
    }
    return response;
  };
  const send = process.send.bind(process);
  process.send = (message, ...args) => {
    if (message.type === 'factory-ready') record('ready');
    return send(message, ...args);
  };
}

function dispatch(service) {
  if (!existsSync(file('job'))) return;
  try {
    service.serverControl.allowNewBlock();
  } catch (error) {
    if (error.code !== 'FACTORY_ADMISSION_PAUSED') throw error;
    if (existsSync(file('hold')) && !existsSync(file('waiting'))) appendFileSync(file('waiting'), String(process.pid));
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
