import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { relative, join } from 'node:path';

// Only live callers share a result. A later verification always starts fresh.
export async function shareWorkCheck(directory, inputs, signal, run, onJoin) {
  const key = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
  const path = relative(process.cwd(), join(directory, key + '.sock'));
  if (!supportsSocket(path)) return run();
  const waiting = new Set();
  const server = createServer((socket) => {
    waiting.add(socket);
    onJoin();
    socket.on('error', () => socket.destroy());
    socket.once('close', () => waiting.delete(socket));
  });
  try {
    await once(server.listen(path), 'listening');
  } catch (error) {
    if (error.code !== 'EADDRINUSE') return run();
    return joinRun(path, signal, inputs.timeoutMs, run);
  }
  return publishResult(server, waiting, run);
}

function completed(result) {
  return !result.error && !result.timedOut && Number.isInteger(result.status);
}

async function publishResult(server, waiting, run) {
  let payload;
  try {
    const result = await run();
    if (completed(result)) payload = JSON.stringify({ ...result, shared: true });
    return result;
  } finally {
    server.close();
    for (const socket of waiting) socket.end(payload);
  }
}

async function receiveResult(path, signal, timeoutMs) {
  const socket = createConnection({ path, signal });
  socket.setTimeout(timeoutMs, () => socket.destroy());
  try {
    let text = '';
    socket.setEncoding('utf8');
    for await (const chunk of socket) text += chunk;
    const result = JSON.parse(text);
    if ([completed(result), typeof result.stdout === 'string', typeof result.stderr === 'string'].every(Boolean))
      return result;
  } catch {
    // An interrupted owner cannot supply proof. Verify in this caller's own snapshot.
  } finally {
    socket.destroy();
  }
}

function supportsSocket(path) {
  return process.platform !== 'win32' && Buffer.byteLength(path) <= 100;
}

async function joinRun(path, signal, timeoutMs, run) {
  const shared = await receiveResult(path, signal, timeoutMs);
  signal.throwIfAborted();
  return shared ?? run();
}
