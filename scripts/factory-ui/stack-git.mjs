import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { redactValue } from './activity.mjs';
import { cleanEnvironment, git } from './common.mjs';
import { beginActivity, diagnosticContext } from './diagnostic-activity.mjs';

const diagnosticLimit = 8192;

function captureTail(stream) {
  const capture = { bytes: 0, tail: Buffer.alloc(0) };
  stream.on('data', (chunk) => {
    capture.bytes += chunk.length;
    capture.tail = Buffer.concat([capture.tail, chunk.subarray(-diagnosticLimit)]).subarray(-diagnosticLimit);
  });
  return capture;
}

function streamGit({ cwd, args, signal }) {
  signal.throwIfAborted();
  const child = spawn('git', ['-C', cwd, ...args], {
    env: cleanEnvironment(),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = captureTail(child.stdout);
  const stderr = captureTail(child.stderr);
  const stop = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      if (error.code !== 'ESRCH') child.kill();
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  return new Promise((resolve) => {
    let launchError;
    child.once('error', (error) => {
      launchError = error;
    });
    child.once('close', (exitStatus, signalName) => {
      signal.removeEventListener('abort', stop);
      resolve({ exitStatus, signalName, stdout, stderr, launchError });
    });
  });
}

function revision(checkout, name) {
  try {
    return git(checkout, 'rev-parse', '--verify', '-q', name);
  } catch {
    return null;
  }
}

function checkoutState(checkout) {
  if (!existsSync(checkout) || git(checkout, 'rev-parse', '--show-toplevel') !== checkout)
    return { checkout, head: null };
  return {
    checkout,
    head: revision(checkout, 'HEAD'),
    branch: git(checkout, 'branch', '--show-current'),
    mergeHead: revision(checkout, 'MERGE_HEAD'),
    revertHead: revision(checkout, 'REVERT_HEAD'),
  };
}

function recordFailureState(checkout) {
  try {
    return checkoutState(checkout);
  } catch (error) {
    return { checkout, error: redactValue(error.message).slice(-diagnosticLimit) };
  }
}

function retainOutput(result, row) {
  const { stdout, stderr, launchError, exitStatus, signalName } = result;
  const output = stdout.tail.toString();
  const diagnostic = redactValue([output, stderr.tail.toString(), launchError?.message].filter(Boolean).join('\n'));
  Object.assign(row, {
    exitStatus,
    signal: signalName,
    stdoutBytes: stdout.bytes,
    stderrBytes: stderr.bytes,
    diagnostic: diagnostic.trim().slice(-diagnosticLimit),
  });
  return output.trim();
}

function finishedOutput(result, row, { signal, log }) {
  const stdout = retainOutput(result, row);
  if (log && row.diagnostic) appendFileSync(log, row.diagnostic + '\n', { mode: 0o600 });
  signal.throwIfAborted();
  if (result.launchError) throw result.launchError;
  return stdout;
}

function retainFailure(error, row, { cwd, statePath = cwd, log }) {
  row.state = recordFailureState(statePath);
  row.diagnostic ||= redactValue(error.message).slice(-diagnosticLimit);
  Object.assign(error, { exitCode: row.exitStatus, commandOutput: row.diagnostic });
  if (log && existsSync(log)) error.evidence = [{ path: log, label: 'Stack Git output' }];
  return error;
}

export async function runStackGit(input, row) {
  const finish = beginActivity('git', row.operation, diagnosticContext(input.cwd));
  try {
    const stdout = finishedOutput(await streamGit(input), row, input);
    if (row.exitStatus !== 0) throw Error(`Git ${row.operation} failed (${row.signal ?? row.exitStatus}).`);
    finish('Completed');
    return stdout;
  } catch (error) {
    finish('Failed');
    throw retainFailure(error, row, input);
  }
}
