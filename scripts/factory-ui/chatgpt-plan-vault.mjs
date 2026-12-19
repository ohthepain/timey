import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { digest, requireThat, writeJson } from './common.mjs';
import { owningProjectRoot } from './project-env.mjs';
import { readStoreConfig } from './stores/config.mjs';

function configuredOwner(profile, env) {
  return [
    env.FACTORY_HOSTED === '1',
    env.FACTORY_PUBLIC_ORIGIN?.startsWith('https://'),
    env.FACTORY_WORKSPACE,
    isAbsolute(env.FACTORY_CHATGPT_PLAN_HOME || ''),
    /^[a-f0-9]{64}$/i.test(env.FACTORY_CHATGPT_PLAN_SECRET),
    profile.operatorId,
    !profile.operatorId?.includes(','),
    env.FACTORY_OPERATOR_SUBJECTS === profile.operatorId,
  ].every(Boolean);
}

function remoteChat(profile = {}) {
  return profile.machine === 'remote' && profile.method === 'chatgpt' && profile.runnerId === 'remote';
}

export function isPlanProfile(root, profile) {
  if (![root, profile].every(Boolean)) return false;
  if (!remoteChat(profile) || !configuredOwner(profile, process.env)) return false;
  const checkout = owningProjectRoot(root);
  return [
    checkout === realpathSync(process.env.FACTORY_WORKSPACE),
    readStoreConfig(checkout).projectId === profile.projectId,
  ].every(Boolean);
}

function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  requireThat(
    [info.isDirectory(), realpathSync(path) === path, info.uid === process.getuid(), (info.mode & 0o077) === 0].every(
      Boolean
    ),
    'Remote ChatGPT needs a private runner directory owned by Factory.'
  );
  return path;
}

export function planVault(root, profile) {
  requireThat(isPlanProfile(root, profile), 'Remote ChatGPT requires a dedicated single-owner runner.');
  const base = process.env.FACTORY_CHATGPT_PLAN_HOME;
  const checkout = realpathSync(process.env.FACTORY_WORKSPACE);
  requireThat(!(base + sep).startsWith(checkout + sep), 'Keep Remote ChatGPT credentials outside the checkout.');
  const id = digest(
    JSON.stringify([process.env.FACTORY_PUBLIC_ORIGIN, checkout, profile.projectId, profile.operatorId])
  );
  const directory = privateDirectory(join(privateDirectory(base), id));
  const path = join(directory, 'registration.json');
  const key = Buffer.from(process.env.FACTORY_CHATGPT_PLAN_SECRET, 'hex');
  return {
    id,
    home: (identity) => privateDirectory(join(directory, digest(identity))),
    read() {
      if (!existsSync(path)) return {};
      try {
        const { iv, tag, data } = JSON.parse(readFileSync(path, 'utf8'));
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
        decipher.setAAD(Buffer.from(id));
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return JSON.parse(
          Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8')
        );
      } catch {
        throw Error(
          'Cannot open the saved ChatGPT registration. Check the runner storage and original encryption key.'
        );
      }
    },
    save(record) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(id));
      const data = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
      writeJson(path, {
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
      });
    },
  };
}
