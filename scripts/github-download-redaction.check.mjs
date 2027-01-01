import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { recordActivity } from './factory-ui/activity.mjs';
import { retainMergeRepairEvidence } from './factory-ui/flow-repair-evidence.mjs';
import { FlowStore, newFlow } from './factory-ui/flow-store.mjs';
import { StrategyProvider } from './factory-ui/strategy-provider.mjs';

test('GitHub download timeouts keep the host and TLS diagnostic without signed credentials', async (t) => {
  const root = mkdtempSync(resolve('.issues/download-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const diagnostic =
    'Get "https://logs.example.test/job?part=2&sig=fixtureSig%2B%3D&jwt=fixtureJwt&X-Amz-Credential=fixtureKey%2Fscope&X-Amz-Signature=fixtureSignature&X-Amz-Security-Token=fixtureToken": net/http: TLS handshake timeout';
  writeFileSync(
    join(root, 'gh'),
    `#!${process.execPath}\nconsole.error(${JSON.stringify(diagnostic)}); process.exitCode = 1;`,
    { mode: 0o700 }
  );
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  process.env.PATH = root + ':' + path;
  const provider = new StrategyProvider(root, { repository: 'test/example' });
  provider.credentials = { session: async () => ({ token: 'ghs_example' }) };
  const args = ['api', 'repos/test/example/actions/jobs/89/logs'];
  const error = await provider.gh(args).catch((e) => e);
  provider.credentials = null;
  const cliError = await provider.gh(args, join(root, 'job.log')).catch((e) => e);
  assert.ok(error instanceof Error);

  const store = new FlowStore(root);
  const issue = { id: 'download', title: 'Example', content: '' };
  const flow = newFlow(issue, { branch: 'dev', remote: 'origin' });
  flow.blocks
    .find((block) => block.kind === 'merge')
    .attempts.push({ id: 'download', status: 'blocked', summary: error.message });
  store.save(flow, 0);
  const saved = new FlowStore(root).readExisting(issue);
  const summary = saved.blocks.find((block) => block.kind === 'merge').attempts[0].summary;
  const run = {};
  recordActivity(run, {
    method: 'item/completed',
    params: { item: { id: 'gh', type: 'commandExecution', aggregatedOutput: diagnostic } },
  });
  const directory = join(root, '.issues');
  const source = join(directory, 'transport.log');
  writeFileSync(source, diagnostic);
  const repair = retainMergeRepairEvidence(root, root, 'download', { evidence: [{ path: source }] }, 1, directory);
  for (const [label, text] of Object.entries({
    exception: error.message,
    cli: cliError.message,
    stderr: cliError.stderr,
    summary,
    activity: run.output[0].text,
    worker: readFileSync(repair.evidence[0].path, 'utf8'),
    retained: readFileSync(repair.copies[0].path, 'utf8'),
  })) {
    assert.match(text, /logs\.example\.test\/job\?part=2/, label);
    assert.match(text, /TLS handshake timeout/, label);
    assert.doesNotMatch(text, /fixture|%2B%3D|%2Fscope/, label);
    t.diagnostic(label + ' ' + text.trim());
  }
});

test('activity redacts signed values split across command output updates', () => {
  const run = {};
  for (const delta of [
    'https://logs.example.test/job?SiG=first',
    'second&access_token=third',
    'fourth": TLS handshake timeout',
  ]) {
    recordActivity(run, { method: 'item/commandExecution/outputDelta', params: { itemId: 'download', delta } });
    assert.doesNotMatch(run.output[0].text, /first|second|third|fourth/);
  }
  assert.match(run.output[0].text, /logs\.example\.test.*TLS handshake timeout/);
});

test('activity and both repair copies preserve JSON around signed queries with escapes and apostrophes', (t) => {
  const root = mkdtempSync(resolve('.issues/download-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const leading = String.raw`\u002Bstart`;
  const middle = String.raw`fixture\u002Bremaining\/suffix`;
  const embedded = "fixturePrefix'privateSuffix";
  const initial = "'privateLeading";
  const multiline = String.raw`Get 'https://logs.example.test/job?sig=fixtureMultiline'\nTLS handshake timeout`;
  const diagnostic = String.raw`{"url":"https://logs.example.test/job?part=2\u0026sig=fixtureOne\u0026X-Amz-Signature=fixtureTwo\u0026access_token=fixtureThree\u0026page=4","retry":"https://logs.example.test/job\u003Fsig\u003DfixtureFour","escaped":"https://logs.example.test/job?sig=${leading}\u0026page=5\u0026token=${middle}\u0026page=6","signed":"https://logs.example.test/job?sig=${embedded}&page=4&token=${initial}","message":"Get 'https://logs.example.test/job?sig=fixtureQuoted': TLS handshake timeout","multiline":"${multiline}","error":"TLS handshake timeout"}`;
  const run = {};
  recordActivity(run, {
    method: 'item/completed',
    params: { item: { id: 'gh', type: 'commandExecution', aggregatedOutput: diagnostic } },
  });
  const directory = join(root, '.issues');
  const source = join(directory, 'transport.json');
  mkdirSync(directory);
  writeFileSync(source, diagnostic);
  const repair = retainMergeRepairEvidence(root, root, 'download', { evidence: [{ path: source }] }, 1, directory);
  for (const [label, text] of Object.entries({
    activity: run.output[0].text,
    worker: readFileSync(repair.evidence[0].path, 'utf8'),
    retained: readFileSync(repair.copies[0].path, 'utf8'),
  })) {
    t.diagnostic(label + ' ' + text);
    const expected = diagnostic
      .replace(embedded, '[redacted]')
      .replace(initial, '[redacted]')
      .replace(leading, '[redacted]')
      .replace(middle, '[redacted]')
      .replace(/fixture\w+/g, '[redacted]');
    assert.equal(text, expected, label);
    assert.equal(JSON.parse(text).error, 'TLS handshake timeout', label);
  }
});
