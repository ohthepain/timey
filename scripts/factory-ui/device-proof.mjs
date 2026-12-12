import { createHash, createPublicKey, randomUUID, sign, verify } from 'node:crypto';
import { z } from 'zod';
import { requireThat } from './common.mjs';

export const proofWindow = 60_000;

export function deviceFingerprint(publicKey) {
  requireThat(typeof publicKey === 'string' && publicKey.length < 200, 'Invalid device public key.');
  const key = createPublicKey(publicKey);
  requireThat(key.asymmetricKeyType === 'ed25519', 'An Ed25519 device key is required.');
  return createHash('sha256')
    .update(key.export({ type: 'spki', format: 'der' }))
    .digest('base64url');
}

function signedBytes({ origin, runnerId, projectId, time, nonce, action, payload }) {
  return Buffer.from(JSON.stringify(['factory-device-v1', origin, runnerId, projectId, time, nonce, action, payload]));
}

export function signDeviceRequest(identity, action, payload, time = Date.now()) {
  const { origin, runnerId, projectId, privateKey } = identity;
  const message = { origin, runnerId, projectId, time, nonce: randomUUID(), action, payload };
  return { ...message, signature: sign(null, signedBytes(message), privateKey).toString('base64url') };
}

const envelope = z.object({ time: z.int(), nonce: z.uuid(), signature: z.string().regex(/^[\w-]{86}$/) });
export function verifyDeviceProof(publicKey, message, origin, now) {
  const valid =
    envelope.safeParse(message).success && message.origin === origin && Math.abs(now - message.time) <= proofWindow;
  requireThat(
    valid && verify(null, signedBytes(message), publicKey, Buffer.from(message.signature, 'base64url')),
    'The device proof is invalid or expired.'
  );
}
