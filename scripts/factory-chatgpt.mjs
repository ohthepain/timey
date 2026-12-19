import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { planCallback } from './factory-ui/chatgpt-plan-oauth.mjs';

const callback = new URL(planCallback);

function confirmation(url) {
  const query = url.searchParams;
  const allowed = ['state', 'code', 'client_id', 'error'];
  if (allowed.some((key) => query.getAll(key).length > 1)) return null;
  if (!query.get('state') || !['code', 'error'].some((key) => query.get(key))) return null;
  const fields = Object.fromEntries([...query].filter(([key]) => allowed.includes(key)));
  return Buffer.from(JSON.stringify(fields)).toString('base64url');
}

function showReceipt(response, receipt) {
  const nonce = randomBytes(18).toString('base64');
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'nonce-" + nonce + "'",
  });
  response.end(`<!doctype html><html lang="en"><title>Timey Factory sign-in</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<h1>Finish signing in to Factory</h1>
<p>Paste this one-time confirmation into the Remote ChatGPT settings where you started sign-in. Keep it private.</p>
<textarea aria-label="One-time confirmation" readonly rows="8" cols="40">${receipt}</textarea>
<p><button>Copy confirmation</button></p>
<script nonce="${nonce}">
history.replaceState(null, '', location.pathname);
const button=document.querySelector('button');
const field=document.querySelector('textarea');
button.onclick=async()=>{
  field.select();
  try {await navigator.clipboard.writeText(field.value);button.textContent='Copied'}
  catch {button.textContent='Copy the selected text manually'}
};
</script></html>`);
}

export function callbackServer() {
  const server = createServer((request, response) => {
    if (![request.method === 'GET', request.headers.host === callback.host].every(Boolean))
      return response.writeHead(400).end();
    if (!request.url.startsWith(callback.pathname + '?')) return response.writeHead(404).end();
    const url = new URL(request.url, callback);
    const receipt = confirmation(url);
    if (!receipt) return response.writeHead(400).end();
    showReceipt(response, receipt);
    server.close();
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = callbackServer();
  server.on('error', () => {
    console.error('Cannot open the local callback. Close other Factory sign-in helpers and try again.');
    process.exitCode = 1;
  });
  server.listen(Number(callback.port), callback.hostname, () => {
    console.log('Ready. Choose Continue with ChatGPT in Factory settings within five minutes.');
    setTimeout(() => server.close(), 300000).unref();
  });
}
