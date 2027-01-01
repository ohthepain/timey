import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';

async function probe(port, done) {
  const samples = [];
  let timeouts = 0,
    misses = 0,
    maxConsecutiveMisses = 0;
  do {
    const start = performance.now();
    if (await healthy(port)) misses = 0;
    else {
      timeouts++;
      maxConsecutiveMisses = Math.max(maxConsecutiveMisses, ++misses);
    }
    samples.push(performance.now() - start);
    await wait(10);
  } while (!done());
  samples.sort((a, b) => a - b);
  const percentile = (p) => samples[Math.ceil(samples.length * p) - 1];
  return {
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: samples.at(-1),
    samples: samples.length,
    timeouts,
    maxConsecutiveMisses,
  };
}

function fixture(workerData) {
  return new Worker(new URL('./benchmark-fixture.mjs', import.meta.url), { workerData });
}

async function measure(data) {
  const worker = fixture(data);
  const webServer = fixture(null);
  try {
    const [[factoryPort], [webPort]] = await Promise.all([once(worker, 'message'), once(webServer, 'message')]);
    let done = false;
    const result = once(worker, 'message').finally(() => {
      done = true;
    });
    const probes = [probe(webPort, () => done), probe(factoryPort, () => done)];
    worker.postMessage('start');
    const [[timings], web, factory] = await Promise.all([result, ...probes]);
    return { ...timings, web, factory };
  } finally {
    await Promise.all([worker.terminate(), webServer.terminate()]);
  }
}

export async function benchmark(revision, source, roots) {
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Invalid revision');
  const trials = [];
  for (const [trial, order] of [
    [1, ['local', 'efs']],
    [2, ['efs', 'local']],
  ]) {
    for (const storage of order) {
      await sample(roots, storage, source, revision, trial, trials);
    }
  }
  return { revision, trials };
}

if (import.meta.main) {
  try {
    const result = await benchmark(readFileSync('revision', 'utf8'), '/benchmark/source.bundle', {
      local: '/tmp',
      efs: '/efs',
    });
    console.log(JSON.stringify(result));
  } catch {
    console.error('Benchmark failed');
    process.exitCode = 1;
  }
}

async function healthy(port) {
  try {
    const response = await fetch('http://127.0.0.1:' + port + '/api/health', { signal: AbortSignal.timeout(250) });
    if ((await response.text()) !== 'ok') throw new Error('Unexpected health response');
    return true;
  } catch (error) {
    if (!['TimeoutError', 'AbortError'].includes(error.name)) throw error;
    return false;
  }
}

async function sample(roots, storage, source, revision, trial, trials) {
  const root = mkdtempSync(join(roots[storage], 'trial-'));
  try {
    const bundle = join(root, 'source.bundle');
    copyFileSync(source, bundle);
    for (const phase of ['cold', 'warm']) {
      const dir = mkdtempSync(join(root, 'sample-'));
      const result = await measure({ dir, revision, bundle });
      trials.push({ storage, trial, phase, ...result });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
