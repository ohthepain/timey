import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { isolatedCommand } from './factory-ui/investigation-sandbox.mjs';

const mac = { skip: process.platform !== 'darwin' };
function fixture(t) {
  const evidence = join(process.cwd(), '.issues/evidence');
  mkdirSync(evidence, { recursive: true });
  const root = mkdtempSync(join(evidence, 'sandbox-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = mkdtempSync(join(root, 'checkout-'));
  const home = mkdtempSync(join(root, 'home-'));
  const outside = join(root, 'unrelated');
  writeFileSync(outside, 'private');
  symlinkSync(outside, join(cwd, 'link'));
  const controller = new AbortController();
  let output = '';
  function run(source, options) {
    return isolatedCommand(cwd, controller.signal, home, 'node', ['-e', source], {
      ...options,
      onData(chunk) {
        output += chunk;
        options.onData?.(chunk);
      },
    });
  }
  return { cwd, home, outside, controller, run, output: () => output };
}

test(
  'install and execution profiles deny reads and writes outside separate concurrent Git fixtures',
  mac,
  async (t) => {
    const fixtures = [fixture(t), fixture(t)];
    await Promise.all(
      fixtures.map(async ({ home, outside, run, output }, i) => {
        const paths = [outside, 'link', join(process.cwd(), 'package.json'), fixtures[1 - i].outside];
        const probe = `
      const fs = require('node:fs'), assert = require('node:assert/strict');
      assert.equal(process.env.TEST_TOKEN,undefined);
      assert.equal(process.env.TMPDIR, process.env.HOME);
      for (const path of ${JSON.stringify(paths)}) {
        assert.throws(()=>fs.readFileSync(path),{code:'ENOENT'});
        assert.throws(()=>fs.openSync(path,'r+'),e=>['EPERM','ENOENT'].includes(e.code));
        assert.throws(()=>fs.openSync(path,'a'),e=>['EPERM','ENOENT'].includes(e.code));
      }
      require('node:child_process').execFileSync('git',['init','-q',process.env.HOME]);
      fs.writeFileSync(process.env.HOME+'/fixture',String(${i}));
      console.log('isolated');
    `;
        await run(probe, {
          installStore: i ? join(home, 'store') : undefined,
          environment: { TEST_TOKEN: 'private' },
        }).catch((e) => assert.fail(e.message + output()));
        assert.match(output(), /isolated/);
        assert.equal(readFileSync(join(home, 'fixture'), 'utf8'), String(i));
        assert.equal(readFileSync(outside, 'utf8'), 'private');
      })
    );
  }
);

for (const interrupt of ['timeout', 'cancel']) {
  test('sandbox preserves partial output and reaps subprocesses on ' + interrupt, mac, async (t) => {
    const { controller, run, output } = fixture(t);
    const child = `
      const child = require('node:child_process').spawn('sleep',['90'],{stdio:'inherit'});
      console.log('partial',process.pid,child.pid);
      setInterval(()=>{},1000);
    `;
    const timeout = interrupt === 'timeout';
    await assert.rejects(
      run(child, {
        timeoutMs: timeout ? 1500 : 10000,
        onData(chunk) {
          if (!timeout && chunk.includes('partial')) controller.abort();
        },
      }),
      { name: timeout ? 'TimeoutError' : 'AbortError' }
    );
    assert.match(output(), /^partial \d+ \d+/);
    const [, parent, pid] = output().trim().split(' ');
    for (const id of [parent, pid]) assert.throws(() => process.kill(Number(id), 0), { code: 'ESRCH' });
  });
}
