import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { owningProjectRoot } from './project-env.mjs';

// The root-owned service binding identifies the running namespaces as well as the
// login. A manifest copied from a different service cannot authorize this one.
const manifest = '/run/factory-codex-isolation/binding.json';
function protectedEntry(path, directory) {
  const stat = lstatSync(path);
  return stat.uid === 0 && (stat.mode & 0o022) === 0 && (directory ? stat.isDirectory() : stat.isFile());
}

function privateServiceHome(uid, home) {
  if (![uid >= 1000, uid !== 2000, home === homedir(), realpathSync(home) === home].every(Boolean)) return false;
  const directory = lstatSync(home);
  return directory.uid === uid && directory.isDirectory() && (directory.mode & 0o077) === 0;
}

function namespaceMatches(binding, name, key, parent) {
  return (
    typeof binding[parent] === 'string' &&
    binding[parent].startsWith(name + ':[') &&
    binding[parent] !== binding[key] &&
    binding[key] === readlinkSync('/proc/self/ns/' + name)
  );
}

function matchesDeployment(binding, expected) {
  return (
    Object.entries(expected).every(([key, value]) => binding[key] === value) &&
    namespaceMatches(binding, 'pid', 'pidNamespace', 'parentPidNamespace') &&
    namespaceMatches(binding, 'mnt', 'mountNamespace', 'parentMountNamespace')
  );
}

export function isolatedHostedCodex(root, profile) {
  if (
    ![
      process.platform === 'linux',
      process.env.FACTORY_PUBLIC_ORIGIN,
      process.env.FACTORY_OPERATOR_SUBJECTS === profile.operatorId,
    ].every(Boolean)
  )
    return false;
  try {
    const { uid, homedir: home } = userInfo();
    const protectedPaths = ['/run', '/run/factory-codex-isolation'].every((path) => protectedEntry(path, true));
    if (![privateServiceHome(uid, home), protectedPaths, protectedEntry(manifest, false)].every(Boolean)) return false;
    const binding = JSON.parse(readFileSync(manifest, 'utf8'));
    return matchesDeployment(binding, {
      uid,
      subject: profile.operatorId,
      projectId: profile.projectId,
      checkout: owningProjectRoot(root),
      origin: process.env.FACTORY_PUBLIC_ORIGIN,
    });
  } catch {
    return false;
  }
}
