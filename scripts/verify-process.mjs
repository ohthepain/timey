import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';

// Own the spawned process group; cancellation never discovers PIDs by ordering or name.
export function runVerificationProcess(command, args, options, log) {
  writeFileSync(log, '');
  const { signal, timeoutMs, hardTimeout = false, streamOutput = false, ...spawnOptions } = options;
  if (signal?.aborted)
    return Promise.resolve({ status: null, stdout: '', stderr: '', error: 'Verification cancelled.' });
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(command, args, { ...spawnOptions, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    const result = {
      stdout: '',
      stderr: '',
      error: null,
      status: null,
      pid: child.pid,
      startedAt: new Date().toISOString(),
    };
    let escalation;
    let cleanupFailed = false;
    const terminate = (signalName) => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, signalName);
        else child.kill(signalName);
      } catch (error) {
        if (error.code === 'ESRCH') return;
        cleanupFailed = true;
        result.error += `\nCould not stop the owned verification process with ${signalName} (${error.code}): ${error.message}`;
      }
    };
    const stop = (message) => {
      if (escalation) return;
      result.error = message;
      if (hardTimeout && result.timedOut) return terminate('SIGKILL');
      terminate('SIGTERM');
      escalation = setTimeout(() => terminate('SIGKILL'), 2000);
    };
    const abort = () => stop('Verification cancelled. No remaining checks were started.');
    const heartbeatGap = heartbeatMonitor(result);
    const onTimeout = () => {
      if (escalation) return;
      result.timedOut = true;
      heartbeatGap();
      stop(`Verification command timed out after ${timeoutMs / 1000} seconds: ${[command, ...args].join(' ')}`);
    };
    const deadline = timeoutMs && setTimeout(onTimeout, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    const heartbeat = setInterval(() => {
      heartbeatGap();
      console.log(`RUNNING ${command} (${Math.round((Date.now() - Date.parse(result.startedAt)) / 1000)}s): ${log}`);
    }, 15000);
    for (const channel of ['stdout', 'stderr'])
      child[channel].on('data', (chunk) => {
        result[channel] += chunk;
        appendFileSync(log, chunk);
        if (streamOutput) process[channel].write(chunk);
      });
    child.on('error', (error) => {
      result.error = error.message;
    });
    child.on('close', (status) => {
      clearInterval(heartbeat);
      clearTimeout(deadline);
      if (escalation) terminate('SIGKILL');
      clearTimeout(escalation);
      if (cleanupFailed) {
        result.cleanupFailed = true;
        appendFileSync(log, result.error);
      }
      signal?.removeEventListener('abort', abort);
      resolve({ ...result, status, finishedAt: new Date().toISOString() });
    });
    abortIfAlreadyCancelled(signal, abort);
  });
}

function abortIfAlreadyCancelled(signal, abort) {
  if (signal?.aborted) abort();
}

function heartbeatMonitor(result) {
  let last = Date.now();
  return () => {
    const now = Date.now();
    result.longestGapMs = Math.max(result.longestGapMs ?? 0, now - last);
    last = now;
  };
}

function failedBeforeTimeout(result) {
  const output = [result.stdout, result.stderr].join('\n');
  return /^(?:not ok |✖ |AssertionError|FAIL PR repair: [^\n]*\n(?!Repair timed out after ))/m.test(output);
}

export async function recoverInterruptedCheck(first, { signal, timeoutMs, unchanged, retain, retry }) {
  if (![first.timedOut, first.longestGapMs >= timeoutMs, !first.cleanupFailed, !signal.aborted].every(Boolean))
    return first;
  if (failedBeforeTimeout(first) || !unchanged()) return first;
  const interrupted = retain(first);
  signal.throwIfAborted();
  const result = await retry();
  return { ...result, interrupted };
}
