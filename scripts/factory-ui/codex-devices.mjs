import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { DatabaseSync } from 'node:sqlite';
import { digest, requireThat } from './common.mjs';
import { deviceQuota } from './device-quota.mjs';
import { deviceFingerprint, proofWindow, verifyDeviceProof } from './device-proof.mjs';
import { readStoreConfig, repositoryIdentity } from './stores/config.mjs';

const pairLifetime = 5 * 60_000;
const onlineLifetime = 20_000;

export class CodexDevices {
  constructor(root, hosted, options = {}) {
    this.root = root;
    this.hosted = hosted;
    this.now = options.now ?? Date.now;
    this.online = new Map();
    this.pending = new Map();
  }

  get db() {
    if (!this.database) {
      const directory = join(this.root, '.issues', 'devices');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      this.database = new DatabaseSync(join(directory, 'pairings.sqlite'), { timeout: 5000 });
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS pairings (
          owner TEXT NOT NULL, browser TEXT NOT NULL, project TEXT NOT NULL, repository TEXT NOT NULL,
          code TEXT UNIQUE, expiry INTEGER NOT NULL, runner TEXT UNIQUE, publicKey TEXT, fingerprint TEXT,
          label TEXT, checkout TEXT, confirmed INTEGER DEFAULT 0, approved INTEGER DEFAULT 0,
          PRIMARY KEY (owner,browser,project)
        );
        CREATE TABLE IF NOT EXISTS device_nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      `);
    }
    return this.database;
  }

  get projectId() {
    return readStoreConfig(this.root).projectId;
  }

  requireOperator(operatorId) {
    requireThat(this.hosted?.subjects.includes(operatorId), 'The operator no longer has access to this project.');
  }

  row(operatorId, browserId) {
    this.requireOperator(operatorId);
    requireThat(
      typeof browserId === 'string' && /^[\w-]{16,128}$/.test(browserId),
      'Reload Factory to identify this browser.'
    );
    return this.db
      .prepare('SELECT * FROM pairings WHERE owner=? AND browser=? AND project=?')
      .get(operatorId, digest(browserId), this.projectId);
  }

  publicDevice(row = {}) {
    if (!row.runner) return null;
    const status = this.online.get(row.runner);
    const online = status?.seen + onlineLifetime > this.now();
    const health = online ? status : { generation: null, credentials: {} };
    return {
      operatorId: row.owner,
      projectId: row.project,
      runnerId: row.runner,
      deviceId: row.runner,
      repository: row.repository,
      checkout: row.checkout,
      label: row.label,
      fingerprint: row.fingerprint,
      generation: health.generation,
      confirmed: Boolean(row.confirmed),
      approved: Boolean(row.approved),
      online,
      credentials: health.credentials,
    };
  }

  byRunner(operatorId, runnerId) {
    this.requireOperator(operatorId);
    const row = this.db
      .prepare('SELECT * FROM pairings WHERE owner=? AND project=? AND runner=? AND confirmed=1 AND approved=1')
      .get(operatorId, this.projectId, runnerId);
    return this.publicDevice(row);
  }

  local(operatorId, browserId) {
    const row = this.row(operatorId, browserId);
    return row?.approved && row.confirmed ? this.publicDevice(row) : null;
  }

  browser(operatorId, browserId, { action, fingerprint }) {
    const row = this.row(operatorId, browserId);
    const browser = digest(browserId);
    if (action === 'inspect') return { device: this.publicDevice(row) };
    if (action === 'start') return this.start(operatorId, browser, row);
    if (action === 'disconnect') return this.disconnect(operatorId, browser, row);
    requireThat(action === 'confirm', 'Unsupported pairing action.');
    this.confirmBrowser(row, fingerprint);
    return { device: this.local(operatorId, browserId) };
  }

  disconnect(operatorId, browser, row) {
    this.db
      .prepare('DELETE FROM pairings WHERE owner=? AND browser=? AND project=?')
      .run(operatorId, browser, this.projectId);
    this.drop(row?.runner);
    return { device: null };
  }

  confirmBrowser(row, fingerprint) {
    requireThat(row?.confirmed, 'Confirm the same device fingerprint on both ends before the code expires.');
    const result = this.db
      .prepare('UPDATE pairings SET approved=1 WHERE runner=? AND confirmed=1 AND fingerprint=? AND expiry>?')
      .run(row.runner, fingerprint, this.now());
    requireThat(result.changes === 1, 'Pairing expired or fingerprint mismatch.');
  }

  start(operatorId, browser, row) {
    requireThat(!row?.approved, 'Disconnect this computer before pairing another.');
    const repository = repositoryIdentity(this.root);
    requireThat(repository, 'Configure the project Git origin before pairing.');
    const code = randomBytes(18).toString('base64url');
    const expiresAt = this.now() + pairLifetime;
    this.db
      .prepare(
        'INSERT INTO pairings(owner,browser,project,repository,code,expiry) VALUES (?,?,?,?,?,?) ON CONFLICT(owner,browser,project) DO UPDATE SET repository=excluded.repository,code=excluded.code,expiry=excluded.expiry,runner=NULL,publicKey=NULL,fingerprint=NULL,label=NULL,checkout=NULL,confirmed=0 WHERE approved=0'
      )
      .run(operatorId, browser, this.projectId, repository, digest(code), expiresAt);
    return { code, expiresAt, operator: operatorId, project: this.projectId, repository };
  }

  drop(runnerId) {
    this.online.delete(runnerId);
    const command = this.pending.get(runnerId);
    if (command) command.reject(Error('The paired computer disconnected.'));
    this.pending.delete(runnerId);
  }

  redeem(message) {
    const { code, publicKey, label, repository, checkout } = message.payload;
    requireThat(typeof code === 'string' && code.length === 24, 'Pairing code expired or already used.');
    const row = this.db.prepare('SELECT * FROM pairings WHERE code=? AND expiry>?').get(digest(code), this.now());
    requireThat(
      row && row.project === this.projectId && row.repository === repository,
      'Pairing code expired, already used, or belongs to another project.'
    );
    this.requireOperator(row.owner);
    const fingerprint = deviceFingerprint(publicKey);
    verifyDeviceProof(publicKey, message, this.hosted.origin, this.now());
    requireThat(registration.safeParse(message).success, 'Invalid device or checkout.');
    const runnerId = randomUUID();
    const result = this.db
      .prepare(
        'UPDATE pairings SET runner=?,publicKey=?,fingerprint=?,label=?,checkout=?,code=NULL WHERE code=? AND expiry>?'
      )
      .run(runnerId, publicKey, fingerprint, label, checkout, digest(code), this.now());
    requireThat(result.changes === 1, 'Pairing code expired or already used.');
    return { operatorId: row.owner, projectId: row.project, repository, runnerId, fingerprint, label, checkout };
  }

  authenticatedDevice(message) {
    const row = this.db
      .prepare('SELECT * FROM pairings WHERE runner=? AND project=?')
      .get(message.runnerId, message.projectId);
    requireThat(row && row.project === this.projectId, 'Device access was revoked or belongs to another project.');
    this.requireOperator(row.owner);
    verifyDeviceProof(row.publicKey, message, this.hosted.origin, this.now());
    if (message.action === 'confirm') return this.publicDevice(row);
    const device = this.byRunner(row.owner, row.runner);
    requireThat(device, 'Confirm this device in Factory first.');
    return device;
  }

  authenticate(message) {
    const device = this.authenticatedDevice(message);
    this.db.prepare('DELETE FROM device_nonces WHERE expires<?').run(this.now());
    const result = this.db
      .prepare('INSERT OR IGNORE INTO device_nonces(nonce,expires) VALUES (?,?)')
      .run(message.nonce, message.time + proofWindow);
    requireThat(result.changes === 1, 'This device request was already received.');
    return device;
  }

  confirmRunner(binding, payload) {
    requireThat(binding.fingerprint === payload.fingerprint, 'Pairing fingerprint does not match.');
    const result = this.db
      .prepare('UPDATE pairings SET confirmed=1 WHERE runner=? AND expiry>?')
      .run(binding.runnerId, this.now());
    requireThat(result.changes === 1, 'Pairing confirmation expired.');
  }

  invoke(operatorId, browserId, action, payload = {}) {
    const device = this.local(operatorId, browserId);
    requireThat(device?.online, 'Connect the paired computer first.');
    requireThat(
      ['test', 'login', 'login-status', 'cancel-login', 'quota'].includes(action),
      'Unsupported credential action.'
    );
    requireThat(!this.pending.has(device.runnerId), 'A device settings request is already in progress.');
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(device.runnerId);
        reject(Error('The device settings request timed out.'));
      }, 65_000);
      this.pending.set(device.runnerId, {
        id,
        action,
        payload,
        resolve(value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject(error) {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  heartbeat(device, { credentials, generation, result = {} }) {
    const status = publicCredentials(credentials);
    this.online.set(device.runnerId, {
      seen: this.now(),
      generation: version.parse(generation),
      credentials: status,
    });
    const command = this.pending.get(device.runnerId);
    if (!command) return {};
    if (result.id === command.id) {
      this.pending.delete(device.runnerId);
      finishCommand(command, result, status, this.now());
    } else if (!command.sent) {
      command.sent = true;
      return { command: { id: command.id, action: command.action, payload: command.payload } };
    }
    return {};
  }
}

const version = z.uuid().catch(null);
const registration = z.object({
  projectId: z.null(),
  runnerId: z.null(),
  payload: z.object({
    label: z.string().regex(/^[^\p{C}]{1,120}$/u),
    checkout: z.string().regex(/^[^\p{C}]{1,1024}$/u),
  }),
});
const loginResult = z.object({
  loginId: z
    .string()
    .regex(/^[\w-]{1,128}$/)
    .optional()
    .catch(undefined),
  status: z.enum(['pending', 'completed', 'failed', 'expired', 'cancelled']).optional().catch(undefined),
});

function finishCommand(command, result, credentials, now) {
  if (result.failed) command.reject(Error('Codex could not complete the request on the paired computer.'));
  else if (command.action === 'quota') command.resolve(deviceQuota(result.quota));
  else command.resolve({ ...loginResult.parse(result), ok: true, checkedAt: new Date(now).toISOString(), credentials });
}

const methodStatus = z.object({
  credentialVersion: z
    .string()
    .regex(/^[a-f0-9-]{32,64}$/)
    .optional()
    .catch(undefined),
  credentialRef: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .catch(null),
  maskedIdentity: z
    .string()
    .regex(/^[\w.+-]?[•*]+@[\w.-]+$/)
    .optional()
    .catch(undefined),
  expired: z.boolean().catch(false),
  available: z.boolean().catch(false),
});
function publicStatus(value) {
  const status = methodStatus.parse(value ?? {});
  return { ...status, available: Boolean(status.available && status.credentialRef) };
}
function publicCredentials(credentials = {}) {
  const { chatgpt, apiKey, upgrade } = credentials;
  return {
    chatgpt: publicStatus(chatgpt),
    apiKey: publicStatus(apiKey),
    upgrade: upgrade === true ? 'Install or upgrade Codex CLI on the paired computer.' : undefined,
  };
}
