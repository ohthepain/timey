import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { digest, git, requireThat } from './common.mjs';
import { modelManifest } from './flow-block-data.mjs';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function branchName(id) {
  requireThat(/^[a-f0-9]{64}$/.test(id), 'Invalid contribution identity.');
  return 'factory/contributions/' + id;
}
function encodedFile(path) {
  requireThat(
    statSync(path).isFile() && statSync(path).size <= 25 * 1024 * 1024,
    'Device evidence exceeds the file limit.'
  );
  const bytes = readFileSync(path);
  return { data: bytes.toString('base64'), sha256: digest(bytes) };
}
function verifiedBytes(file) {
  const bytes = Buffer.from(file.data, 'base64');
  requireThat(digest(bytes) === file.sha256, 'Device contribution digest did not match.');
  return bytes;
}
export function deviceWorktree(root, directory, id, base) {
  requireThat(
    oid.test(base) && git(root, 'rev-parse', '--verify', base + '^{commit}') === base,
    'Required device revision is unavailable.'
  );
  const checkout = join(directory, 'checkout');
  if (!existsSync(checkout)) git(root, 'worktree', 'add', '-b', branchName(id), checkout, base);
  requireThat(
    git(checkout, 'symbolic-ref', '--short', 'HEAD') === branchName(id),
    'The device checkout belongs to another assignment.'
  );
  return checkout;
}
function checkoutFile(checkout, file) {
  const path = realpathSync(resolve(checkout, file));
  const parts = relative(realpathSync(checkout), path).split(sep);
  requireThat(!parts.some((part) => ['..', '.git'].includes(part)), 'Choose device evidence inside the worktree.');
  return path;
}
function declaredEvidence(checkout, manifest) {
  return Object.fromEntries(
    Object.entries(manifest.files ?? {}).map(([key, file]) => {
      requireThat(/^[\w-]+$/.test(key), 'Invalid evidence declaration.');
      const path = checkoutFile(checkout, file);
      return [key, { ...encodedFile(path), name: basename(path) }];
    })
  );
}
function declaredReplays(manifest) {
  const replay = manifest.orderedBrowserReplay ?? {};
  return ['results', 'comparison'].filter((key) => Object.hasOwn(replay, key));
}
function replayAttachments(bytes) {
  const report = JSON.parse(bytes);
  const files = new Map((report.files ?? []).map(({ name, sha256 }) => [name, sha256]));
  if (report.attachmentIndex) files.set(report.attachmentIndex.path, report.attachmentIndex.sha256);
  return files;
}
function replayPath(name) {
  requireThat(
    typeof name === 'string' &&
      name.split('/').every((part) => /^[\w.-]+$/.test(part) && !['.', '..', '.git'].includes(part)),
    'Invalid replay attachment path.'
  );
  return name;
}
function collectReplays(checkout, manifest) {
  return Object.fromEntries(
    declaredReplays(manifest).map((key) => {
      const path = checkoutFile(checkout, manifest.orderedBrowserReplay[key]);
      const file = encodedFile(path);
      const files = Array.from(replayAttachments(verifiedBytes(file)), ([name, sha256]) => {
        const attachment = encodedFile(checkoutFile(dirname(path), replayPath(name)));
        requireThat(attachment.sha256 === sha256, 'Device replay attachment digest did not match.');
        return [name, attachment];
      });
      return [key, { file, files: Object.fromEntries(files) }];
    })
  );
}
export function collectDeviceContribution(checkout, id, base, output, writable, schema) {
  const head = git(checkout, 'rev-parse', 'HEAD');
  const manifest = modelManifest(output);
  const evidence = {
    files: declaredEvidence(checkout, manifest),
    replays: collectReplays(checkout, manifest),
    classic: collectClassic(checkout, output, schema),
  };
  requireThat(!writable || !git(checkout, 'status', '--porcelain'), 'Commit the device contribution before delivery.');
  if (head === base) return { head, ...evidence };
  requireThat(writable, 'Read-only device work cannot contribute a commit.');
  const path = join(dirname(checkout), 'contribution.bundle');
  git(checkout, 'bundle', 'create', path, 'refs/heads/' + branchName(id), '^' + base);
  return { head, ...evidence, bundle: encodedFile(path) };
}

export function acceptDeviceContribution(
  checkout,
  id,
  base,
  { head, files, bundle, replays = {}, classic = [] },
  output,
  writable,
  schema
) {
  const current = requireDeliveryBase(checkout, base, head, writable);
  const result = workerSchema(schema)
    ? retainedClassic(checkout, id, classic, output)
    : retainedOutput(checkout, id, files, replays, output);
  if (current !== head) importBundle(checkout, id, base, head, bundle);
  return result;
}
function requireDeliveryBase(checkout, base, head, writable) {
  const current = git(checkout, 'rev-parse', 'HEAD');
  requireThat(oid.test(head) && [base, head].includes(current), 'The hosted checkout changed before delivery.');
  if (head !== base)
    requireThat(
      writable && !git(checkout, 'status', '--porcelain'),
      'Device delivery requires a clean claimed checkout.'
    );
  return current;
}
function retainedOutput(checkout, id, files, replays, output) {
  const manifest = modelManifest(output);
  const paths = retainDeclaredFiles(checkout, id, manifest, files);
  const keys = declaredReplays(manifest);
  requireThat(
    JSON.stringify(Object.keys(replays).sort()) === JSON.stringify([...keys].sort()),
    'Device replay evidence is incomplete.'
  );
  if (keys.length)
    manifest.orderedBrowserReplay = Object.fromEntries(
      keys.map((key) => [key, retainReplay(checkout, id, key, replays[key])])
    );
  if (Object.keys(paths).length + keys.length === 0) return output;
  return output.replace(
    /(\x60{3}flow-result\s*)[\s\S]*?(\x60{3})\s*$/,
    (_, start, end) => start + JSON.stringify({ ...manifest, files: paths }) + '\n' + end
  );
}
function retainDeclaredFiles(checkout, id, manifest, files) {
  const declared = Object.keys(manifest.files ?? {}).sort();
  requireThat(JSON.stringify(Object.keys(files).sort()) === JSON.stringify(declared), 'Device evidence is incomplete.');
  const paths = {};
  for (const [key, file] of Object.entries(files)) {
    requireThat(/^[\w-]+$/.test(key), 'Invalid device evidence key.');
    const path = join(evidenceDirectory(checkout, id), key + '-' + basename(file.name));
    atomicBytes(path, verifiedBytes(file));
    paths[key] = path;
  }
  return paths;
}
function retainReplay(checkout, id, key, replay) {
  const directory = evidenceDirectory(checkout, id, [key]);
  const result = verifiedBytes(replay.file);
  const path = join(directory, 'results.json');
  for (const [name, sha256] of replayAttachments(result)) {
    const parts = replayPath(name).split('/');
    const leaf = parts.pop();
    const file = replay.files[name];
    requireThat(file?.sha256 === sha256, 'Device replay attachment is missing or changed.');
    atomicBytes(join(evidenceDirectory(checkout, id, [key, ...parts]), leaf), verifiedBytes(file));
  }
  atomicBytes(path, result);
  return path;
}
function evidenceDirectory(checkout, id, children = []) {
  branchName(id);
  let path = realpathSync(checkout);
  for (const part of ['.issues', 'factory-device-evidence', id, ...children]) {
    path = join(path, part);
    if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
    requireThat(realpathSync(path) === path, 'Unsafe device evidence directory.');
  }
  return path;
}
function importBundle(checkout, id, base, head, file) {
  const path = join(evidenceDirectory(checkout, id), 'incoming.bundle');
  atomicBytes(path, verifiedBytes(file));
  const ref = 'refs/heads/' + branchName(id);
  requireThat(
    git(checkout, 'bundle', 'list-heads', path) === head + ' ' + ref,
    'The contribution branch does not match the candidate.'
  );
  git(checkout, 'bundle', 'verify', path);
  git(checkout, '-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', path, ref + ':' + ref);
  git(checkout, 'merge-base', '--is-ancestor', base, head);
  const issueEntry = git(checkout, 'ls-tree', head, '--', '.issues');
  requireThat(
    !issueEntry || issueEntry.startsWith('040000 tree '),
    'A device contribution cannot redirect Factory evidence storage.'
  );
  requireThat(
    !git(checkout, 'ls-tree', head, '--', '.issues/factory-device-evidence'),
    'A device contribution cannot replace Factory evidence.'
  );
  git(checkout, '-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-edit', head);
}

function atomicBytes(path, bytes) {
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}

function workerSchema(schema) {
  return schema?.required?.includes('implementation_complete');
}
function collectClassic(checkout, output, schema) {
  if (!workerSchema(schema)) return [];
  return JSON.parse(output).artifacts.map((artifact) => {
    const path = checkoutFile(checkout, artifact.path);
    requireThat(
      [resolve(checkout, artifact.path), resolve(realpathSync(checkout), relative(checkout, artifact.path))].includes(
        path
      ),
      'Choose a regular device artifact without symlinks.'
    );
    const file = encodedFile(path);
    requireThat(file.sha256 === artifact.sha256, 'Worker artifact digest did not match.');
    return { ...file, name: basename(path) };
  });
}
function retainedClassic(checkout, id, files, output) {
  const result = JSON.parse(output);
  requireThat(result.artifacts.length === files.length, 'Device worker artifacts are incomplete.');
  if (!files.length) return output;
  result.artifacts = files.map((file, index) => {
    const bytes = verifiedBytes(file);
    requireThat(file.sha256 === result.artifacts[index].sha256, 'Worker artifact digest did not match.');
    const path = join(evidenceDirectory(checkout, id), index + '-' + basename(file.name));
    atomicBytes(path, bytes);
    return { path, sha256: file.sha256 };
  });
  return JSON.stringify(result);
}
