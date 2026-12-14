import { digest, requireThat } from './common.mjs';
import { CodexDevices } from './codex-devices.mjs';
import { exchangeDeviceAttempt } from './device-attempts.mjs';

function requireDeviceEndpoint(hosted, request) {
  requireThat(
    hosted &&
      request.headers.host === hosted.host &&
      request.method === 'POST' &&
      request.headers['content-type'] === 'application/json',
    'Use the configured HTTPS device endpoint.'
  );
}

export function codexDeviceRoutes(service, hosted, body) {
  const devices = (service.codexDevices = new CodexDevices(service.root, hosted));
  async function signedRequest(header, request, response) {
    try {
      const signed = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
      devices.authenticate(signed);
      const payload = await body(request, signed.action === 'exchange' ? 64 * 1024 * 1024 : 65536);
      requireThat(digest(JSON.stringify(payload)) === signed.payload.hash, 'The signed device payload does not match.');
      return { device: devices.authenticatedDevice(signed), action: signed.action, payload };
    } catch {
      response.statusCode = 403;
      response.end(JSON.stringify({ error: 'Device authentication failed. Check access and pairing.' }));
      return null;
    }
  }
  const actions = new Map([
    [
      'confirm',
      (binding, payload) => {
        devices.confirmRunner(binding, payload);
        return {};
      },
    ],
    ['heartbeat', (binding, payload) => devices.heartbeat(binding, payload)],
    ['exchange', (binding, payload) => exchangeDeviceAttempt(service.root, binding, payload)],
  ]);
  return async function device(request, response) {
    response.setHeader('Content-Type', 'application/json');
    requireDeviceEndpoint(hosted, request);
    const header = request.headers['x-factory-device-proof'];
    if (!header) {
      const message = await body(request);
      requireThat(message.action === 'redeem', 'Device proof required.');
      return response.end(JSON.stringify(devices.redeem(message)));
    }
    const signed = await signedRequest(header, request, response);
    if (!signed) return;
    const { device, action, payload } = signed;
    const handle = actions.get(action);
    requireThat(handle, 'Unsupported device request.');
    const value = await handle(device, payload);
    return response.end(JSON.stringify(value));
  };
}
