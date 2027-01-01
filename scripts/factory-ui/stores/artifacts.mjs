import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, link, unlink, readdir, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { classifyUploadFailure, recoverCheckpointUpload } from './checkpoint-upload.mjs';
import { Readable } from 'node:stream';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  GetBucketVersioningCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
} from '@aws-sdk/client-s3';
import { readProjectEnv } from '../project-env.mjs';
import { beginActivity } from '../diagnostic-activity.mjs';
import { createFactoryPool, withPostgresOperation } from './postgres-connection.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const validDigest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function requireArtifact(condition, message, code = 'ARTIFACT_INVALID') {
  if (condition) return;
  throw Object.assign(Error(message), { code });
}

function component(value, label) {
  requireArtifact(typeof value === 'string' && /^[\w][\w.-]{0,127}$/.test(value), `Choose a valid ${label}.`);
  return value;
}

function reference(store, hash, bytes, mediaType, purpose) {
  return {
    storeId: store.id,
    key: `${store.projectId}/sha256/${hash}`,
    sha256: hash,
    bytes,
    mediaType,
    ...(store.kind === 's3' && purpose === 'coordination' && { purpose }),
  };
}

function validateRef(store, ref) {
  requireArtifact(ref?.storeId === store.id && validDigest(ref.sha256), 'Choose an artifact from this store.');
  requireArtifact(ref.key === `${store.projectId}/sha256/${ref.sha256}`, 'The artifact belongs to another project.');
  requireArtifact(Number.isSafeInteger(ref.bytes) && ref.bytes >= 0, 'The artifact size is invalid.');
}

function verified(ref, bytes) {
  requireArtifact(
    bytes.length === ref.bytes && digest(bytes) === ref.sha256,
    'Retained artifact contents changed. Reconcile the evidence before using it.',
    'ARTIFACT_CORRUPT'
  );
  return bytes;
}

async function bodyBytes(body) {
  if (typeof body === 'string' || body instanceof Uint8Array) return Buffer.from(body);
  requireArtifact(body?.[Symbol.asyncIterator], 'Supply artifact bytes or a readable stream.');
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function storageGuidance(code, transient) {
  if (['ETIMEDOUT', 'RequestTimeout', 'TimeoutError'].includes(code))
    return 'The request timed out. Check connectivity to the artifact store and retry once it responds.';
  if (['EPIPE', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code))
    return 'Check the connection to the artifact store and retry once it is stable.';
  if (['AccessDenied', 'Forbidden', 'EACCES', 'EPERM'].includes(code))
    return 'Check that the runner has permission for this operation on the artifact store.';
  if (transient) return 'Wait a moment and retry the upload.';
  return 'Check the configured store and permissions.';
}

function storageDiagnostic(error, action) {
  const code = [error.code, error.name].find((value) => typeof value === 'string' && /^[\w-]{1,60}$/.test(value));
  const failure = action === 'upload' ? classifyUploadFailure(code, error.$metadata?.httpStatusCode) : {};
  const providerCode = failure.transient && (!code || code === 'Error') ? failure.code : code;
  return { providerCode, guidance: storageGuidance(providerCode, failure.transient) };
}

function storageFailure(error, action) {
  if (String(error.code || '').startsWith('ARTIFACT_')) return error;
  const { providerCode, guidance } = storageDiagnostic(error, action);
  const { attempts, totalRetryDelay } = error.$metadata ?? {};
  const details = providerCode ? [providerCode] : [];
  if (Number.isSafeInteger(attempts) && attempts >= 0) details.push(`attempts: ${attempts}`);
  if (Number.isFinite(totalRetryDelay) && totalRetryDelay >= 0)
    details.push(`total retry delay: ${totalRetryDelay} ms`);
  const reason = details.length ? ' (' + details.join(', ') + ')' : '';
  return Object.assign(Error(`Artifact ${action} failed${reason}. ${guidance}`), {
    code: 'STORE_UNAVAILABLE',
    providerCode,
  });
}

class ArtifactStore {
  constructor(config, options) {
    this.id = component(config.id, 'Artifact store');
    this.kind = config.kind;
    this.projectId = component(options.projectId, 'project identity');
    this.config = config;
    this.root = options.root;
  }
  async put({ body, mediaType = 'application/octet-stream', purpose, verify = false, reuse = false, checkpoint }) {
    const bytes = await bodyBytes(body);
    requireArtifact(typeof mediaType === 'string' && mediaType.length < 256, 'Choose a valid artifact media type.');
    const ref = reference(this, digest(bytes), bytes.length, mediaType, purpose);
    if (checkpoint && this.kind === 's3') return this.uploadCheckpoint(ref, bytes, checkpoint);
    try {
      if (reuse && (await this.hasVerifiedObject(ref))) return ref;
      if (verify) await this.writeVerified(ref, bytes);
      else await this.write(ref, bytes);
    } catch (error) {
      throw storageFailure(error, 'upload');
    }
    return ref;
  }
  hasVerifiedObject() {
    return false;
  }
  async writeVerified(ref, bytes) {
    await this.write(ref, bytes);
    verified(ref, await this.get(ref));
  }
  objectIdentity(ref) {
    validateRef(this, ref);
    return JSON.stringify([this.kind, this.id, ref.key]);
  }
  async get(ref) {
    validateRef(this, ref);
    try {
      return await this.readVerified(ref);
    } catch (error) {
      throw storageFailure(error, 'read');
    }
  }
  async readVerified(ref) {
    return verified(ref, await this.read(ref));
  }
  async open(ref) {
    return Readable.from(await this.get(ref));
  }
  async inspect(ref) {
    try {
      await this.get(ref);
      return { ...ref };
    } catch (error) {
      if (error.code === 'ARTIFACT_MISSING') return null;
      throw error;
    }
  }
  async probe() {
    await this.inspect(reference(this, digest(Buffer.alloc(0)), 0, 'application/octet-stream'));
    return { ok: true };
  }
  async remove(ref) {
    validateRef(this, ref);
    try {
      await this.delete(ref);
    } catch (error) {
      throw storageFailure(error, 'deletion');
    }
  }
}

class FileArtifacts extends ArtifactStore {
  constructor(config, options) {
    super(config, options);
    this.directory = resolve(options.root, config.directory || `.issues/store-artifacts/${this.id}`);
  }
  localDirectory() {
    return this.directory;
  }
  path(ref) {
    return join(this.directory, this.projectId, ref.sha256);
  }
  objectIdentity(ref) {
    validateRef(this, ref);
    return JSON.stringify([this.kind, this.path(ref)]);
  }
  async write(ref, bytes) {
    const file = this.path(ref);
    await mkdir(join(this.directory, this.projectId), { recursive: true });
    const temporary = file + '.' + randomUUID();
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
    try {
      await link(temporary, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      await unlink(temporary).catch(() => {});
    }
    verified(ref, await this.read(ref));
    await writeFile(file + '.json', JSON.stringify(ref), { mode: 0o600, flag: 'wx' }).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  async read(ref) {
    try {
      requireArtifact((await lstat(this.path(ref))).isFile(), 'Artifact storage requires a regular file.');
      return await readFile(this.path(ref));
    } catch (error) {
      if (error.code === 'ENOENT')
        throw Object.assign(Error('The retained artifact is missing.'), { code: 'ARTIFACT_MISSING' });
      throw error;
    }
  }
  async delete(ref) {
    for (const path of [this.path(ref), this.path(ref) + '.json'])
      await unlink(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
  }
  async list() {
    const directory = join(this.directory, this.projectId);
    const names = await readdir(directory).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const refs = [];
    for (const name of names.filter(validDigest)) {
      const metadata = await readFile(join(directory, name + '.json'), 'utf8')
        .then(JSON.parse)
        .catch(() => null);
      const details = await lstat(join(directory, name));
      requireArtifact(details.isFile(), 'Artifact storage requires a regular file.');
      const size = details.size;
      refs.push(reference(this, name, size, metadata?.mediaType || 'application/octet-stream'));
    }
    return refs;
  }
}

function missingS3(error) {
  return error.$metadata?.httpStatusCode === 404 || ['NoSuchKey', 'NotFound'].includes(error.name);
}

function skipMissingS3(error) {
  if (missingS3(error)) return null;
  throw error;
}

function deletionFailure(providerCode) {
  const code = typeof providerCode === 'string' && /^[a-zA-Z0-9]+$/.test(providerCode) ? providerCode : 'UnknownError';
  return Object.assign(Error(`S3 could not delete an artifact (${code}).`), {
    code: 'ARTIFACT_DELETE_FAILED',
    providerCode: code,
  });
}

function s3Transfer(attempts, bytesRead = 0, bytesWritten = 0) {
  return { attempts, bytesRead, bytesWritten };
}

function conditionalPutConflict(error) {
  return [409, 412].includes(error.$metadata?.httpStatusCode);
}

class S3Artifacts extends ArtifactStore {
  #coordinationBodies = new Map();
  #coordinationBytes = 0;
  static #cacheByteLimit = 64 * 1024 * 1024;
  static #cacheEntryLimit = 256;

  constructor(config, options) {
    super(config, options);
    const env = { ...readProjectEnv(options.root), ...process.env };
    this.bucket = config.bucket || env[config.bucketEnv || 'FACTORY_ARTIFACTS_BUCKET'];
    this.region = config.region || env[config.regionEnv || 'FACTORY_ARTIFACTS_BUCKET_REGION'];
    requireArtifact(this.bucket && this.region, 'Configure the artifact bucket and its region.');
    this.prefix = String(config.prefix || 'factory/artifacts').replace(/^\/+|\/+$/g, '');
    this.client = options.s3Client || new S3Client({ region: this.region });
    this.checkpointClient = options.s3Client || new S3Client({ region: this.region, maxAttempts: 1 });
    this.registerUpload = options.registerUpload;
    this.withUpload = options.withUpload;
  }
  request(command, operation, checkpoint) {
    if (!checkpoint) return this.client.send(command);
    checkpoint.operation = operation;
    return this.checkpointClient.send(command, { abortSignal: checkpoint.signal });
  }
  async send(command, { cached, conflictReadback = false, checkpoint } = {}) {
    const operation = command.constructor.name.replace(/Command$/, '');
    const s3Kind = conflictReadback ? 'conflict-readback' : undefined;
    const record = beginActivity('s3', operation, { project: this.projectId, store: this.id, s3Kind });
    let metadata;
    try {
      const result = await this.request(command, operation, checkpoint);
      metadata = result?.$metadata;
      const body = operation === 'GetObject' ? Buffer.from(await result.Body.transformToByteArray()) : null;
      record('Completed', s3Transfer(metadata?.attempts ?? 1, body?.byteLength, command.input.ContentLength));
      return body === null ? result : { body, etag: result.ETag };
    } catch (error) {
      const attempts = (metadata ?? error.$metadata)?.attempts ?? 0;
      if (cached && error.$metadata?.httpStatusCode === 304) {
        record('Completed', s3Transfer(attempts || 1));
        return cached;
      }
      record('Failed', {
        ...s3Transfer(attempts),
        s3Kind: operation === 'PutObject' ? (conditionalPutConflict(error) ? 'put-conflict' : 'put-failure') : s3Kind,
      });
      throw error;
    }
  }
  objectKey({ key, purpose }) {
    const prefix = purpose === 'coordination' ? 'factory/coordination-artifacts' : this.prefix;
    return `${prefix}/${key}`;
  }
  objectIdentity(ref) {
    validateRef(this, ref);
    return JSON.stringify([this.kind, this.bucket, this.objectKey(ref)]);
  }
  describeUpload({ sha256, bytes, purpose }) {
    const key = this.projectId + '/sha256/' + sha256;
    return {
      bucket: this.bucket,
      objectKey: this.objectKey({ key, purpose }),
      sha256,
      bytes,
    };
  }
  matchesRegisteredUpload(upload) {
    return (
      this.bucket === upload.bucket &&
      validDigest(upload.sha256) &&
      [undefined, 'coordination'].some(
        (purpose) => this.describeUpload({ ...upload, purpose }).objectKey === upload.objectKey
      )
    );
  }
  async headUpload(upload) {
    const head = await this.send(new HeadObjectCommand({ Bucket: this.bucket, Key: upload.objectKey })).catch(
      skipMissingS3
    );
    if (head) requireArtifact(Number(head.ContentLength) === upload.bytes, 'The S3 artifact size changed.');
    return head;
  }
  async hasVerifiedObject(ref, checkpoint) {
    const head = await this.send(
      new HeadObjectCommand({
        Bucket: this.bucket,
        Key: this.objectKey(ref),
        ChecksumMode: 'ENABLED',
      }),
      { checkpoint }
    ).catch(skipMissingS3);
    if (!head) return false;
    requireArtifact(Number(head.ContentLength) === ref.bytes, 'The S3 artifact size changed.', 'ARTIFACT_CORRUPT');
    const expected = Buffer.from(ref.sha256, 'hex').toString('base64');
    if (checkpoint || head.ChecksumSHA256 !== expected) verified(ref, await this.read(ref, { checkpoint }));
    return true;
  }
  bucketVersioning() {
    this.versioning ??= this.send(new GetBucketVersioningCommand({ Bucket: this.bucket })).catch((error) => {
      this.versioning = null;
      throw error;
    });
    return this.versioning;
  }
  async versionPage(key) {
    const page = await this.send(new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: key, MaxKeys: 1000 }));
    const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
      .filter(({ Key }) => Key === key)
      .map(({ Key, VersionId }) => ({ Key, VersionId }));
    requireArtifact(
      objects.every(({ VersionId }) => typeof VersionId === 'string' && VersionId.length),
      'S3 returned an unverified version.'
    );
    return { objects, more: objects.length > 0 && page.IsTruncated === true };
  }
  async removeRegisteredUpload(upload) {
    if (!this.matchesRegisteredUpload(upload)) return false;
    const key = upload.objectKey;
    const head = await this.headUpload(upload);
    if ((await this.bucketVersioning()).Status) {
      await this.removeVersions(key);
    } else if (head) {
      await this.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key, IfMatch: head.ETag }));
    }
    return true;
  }
  async removeVersions(key) {
    for (;;) {
      const { objects } = await this.versionPage(key);
      if (!objects.length) return;
      const result = await this.deleteObjectEntries(objects);
      requireArtifact(!result.Errors?.length, 'S3 could not remove all artifact versions.');
    }
  }
  deleteObjectEntries(objects) {
    return this.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: objects, Quiet: true } }));
  }
  async deletionObjects(upload, versioned, firstPage) {
    const Key = upload.objectKey;
    const head = firstPage && (await this.headUpload(upload));
    if (versioned) return this.versionPage(Key);
    if (!head) return { objects: [] };
    requireArtifact(
      typeof head.ETag === 'string' && head.ETag.length && head.ETag.replaceAll('"', '') !== '*',
      'S3 returned an unverified artifact ETag.'
    );
    return { objects: [{ Key, ETag: head.ETag }] };
  }
  async deleteBatches(objects, outcomes) {
    for (let offset = 0; offset < objects.length; offset += 1000) {
      const batch = objects.slice(offset, offset + 1000).filter(({ Key }) => !outcomes.get(Key));
      if (!batch.length) continue;
      const keys = new Set(batch.map(({ Key }) => Key));
      try {
        const result = await this.deleteObjectEntries(batch);
        for (const { Key, Code } of result.Errors ?? []) {
          if (!keys.has(Key)) throw deletionFailure('UnidentifiedEntry');
          outcomes.set(Key, deletionFailure(Code));
        }
      } catch (error) {
        for (const key of keys) outcomes.set(key, storageFailure(error, 'deletion'));
      }
    }
  }
  async collectDeletionObjects(uploads, versioned, firstPage, outcomes) {
    const objects = [];
    const nextPage = [];
    for (let offset = 0; offset < uploads.length; offset += 16) {
      const group = uploads.slice(offset, offset + 16);
      const results = await Promise.allSettled(
        group.map((upload) => this.deletionObjects(upload, versioned, firstPage))
      );
      for (const [index, result] of results.entries()) {
        const upload = group[index];
        if (result.status === 'rejected') {
          outcomes.set(upload.objectKey, storageFailure(result.reason, 'deletion'));
        } else {
          objects.push(...result.value.objects);
          if (result.value.more) nextPage.push(upload);
        }
      }
    }
    return { objects, nextPage };
  }
  async removeRegisteredUploads(uploads) {
    const outcomes = new Map(uploads.map(({ objectKey }) => [objectKey, null]));
    if (!uploads.length) return outcomes;
    for (const upload of uploads)
      requireArtifact(
        upload.bucket === this.bucket &&
          validDigest(upload.sha256) &&
          typeof upload.objectKey === 'string' &&
          upload.objectKey.endsWith(`/${this.projectId}/sha256/${upload.sha256}`),
        'Choose a registered object in this project and bucket.'
      );
    const { Status } = await this.bucketVersioning();
    let pending = uploads;
    let firstPage = true;
    while (pending.length) {
      const { objects, nextPage } = await this.collectDeletionObjects(pending, Boolean(Status), firstPage, outcomes);
      await this.deleteBatches(objects, outcomes);
      pending = nextPage.filter(({ objectKey }) => !outcomes.get(objectKey));
      firstPage = false;
    }
    return outcomes;
  }
  async writeVerified(ref, bytes) {
    return this.write(ref, bytes, true);
  }
  async uploadCheckpoint(ref, bytes, options) {
    const checkpoint = { ...options };
    await this.protectedWrite(ref, () =>
      recoverCheckpointUpload({
        ref,
        checkpoint,
        inspect: () => this.hasVerifiedObject(ref, checkpoint),
        put: () => this.writeObject(ref, bytes, false, checkpoint),
      })
    );
    return ref;
  }
  async write(ref, bytes, verify = false) {
    return this.protectedWrite(ref, () => this.writeObject(ref, bytes, verify));
  }
  async protectedWrite(ref, write) {
    const upload = this.describeUpload(ref);
    if (this.withUpload) return this.withUpload(upload, write);
    await this.registerUpload?.(upload);
    return write();
  }
  async writeObject(ref, bytes, verify, checkpoint) {
    try {
      await this.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.objectKey(ref),
          Body: bytes,
          ContentType: ref.mediaType,
          ContentLength: ref.bytes,
          IfNoneMatch: '*',
          ChecksumSHA256: Buffer.from(ref.sha256, 'hex').toString('base64'),
          Metadata: { sha256: ref.sha256 },
        }),
        { checkpoint }
      );
    } catch (error) {
      if (!conditionalPutConflict(error)) throw error;
      return verified(ref, await this.read(ref, { conflictReadback: true, checkpoint }));
    }
    if (verify) verified(ref, await this.read(ref));
  }
  async read(ref, options) {
    return (await this.readObject(this.objectKey(ref), options)).body;
  }
  async readVerified(ref) {
    if (ref.purpose !== 'coordination' || ref.bytes > S3Artifacts.#cacheByteLimit) return super.readVerified(ref);
    const key = this.objectKey(ref);
    const cached = this.#coordinationBodies.get(key);
    const result = await this.readObject(key, { cached });
    const body = verified(ref, result.body);
    if (!result.etag || result.etag === '*') return body;
    this.rememberCoordinationBody(key, result === cached ? cached : { etag: result.etag, body: Buffer.from(body) });
    return result === cached ? Buffer.from(body) : body;
  }
  rememberCoordinationBody(key, entry) {
    const entries = this.#coordinationBodies;
    this.#coordinationBytes -= entries.get(key)?.body.length ?? 0;
    entries.delete(key);
    entries.set(key, entry);
    this.#coordinationBytes += entry.body.length;
    while (this.#coordinationBytes > S3Artifacts.#cacheByteLimit || entries.size > S3Artifacts.#cacheEntryLimit) {
      const oldest = entries.keys().next().value;
      this.#coordinationBytes -= entries.get(oldest).body.length;
      entries.delete(oldest);
    }
  }
  async readObject(Key, options) {
    const cached = options?.cached;
    try {
      return await this.send(
        new GetObjectCommand({ Bucket: this.bucket, Key, ...(cached && { IfNoneMatch: cached.etag }) }),
        options
      );
    } catch (error) {
      if (missingS3(error))
        throw Object.assign(Error('The retained artifact is missing.'), { code: 'ARTIFACT_MISSING' });
      throw error;
    }
  }
  async delete(ref) {
    await this.removeRegisteredUpload(this.describeUpload(ref));
  }
  async probe() {
    try {
      const page = await this.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: `${this.prefix}/${this.projectId}/sha256/`,
          MaxKeys: 1,
        })
      );
      const key = page.Contents?.[0]?.Key;
      if (key) await this.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { ok: true };
    } catch (error) {
      throw storageFailure(error, 'connection test');
    }
  }
  async listedReference(object, hash, { withDetails, purpose }) {
    const head = await this.send(new HeadObjectCommand({ Bucket: this.bucket, Key: object.Key }));
    const ref = reference(
      this,
      hash,
      Number(head.ContentLength),
      head.ContentType || 'application/octet-stream',
      purpose
    );
    return withDetails ? { ...ref, modifiedAt: object.LastModified?.toISOString() ?? null } : ref;
  }
  async listPage(page, keyPrefix, options) {
    const objects = (page.Contents || []).filter(
      ({ Key }) => Key.startsWith(keyPrefix) && validDigest(Key.slice(keyPrefix.length))
    );
    const refs = [];
    for (let offset = 0; offset < objects.length; offset += 16) {
      const batch = objects.slice(offset, offset + 16);
      const entries = await Promise.all(
        batch.map((object) =>
          this.listedReference(object, object.Key.slice(keyPrefix.length), options).catch(skipMissingS3)
        )
      );
      refs.push(...entries.filter(Boolean));
    }
    return refs;
  }
  async listPrefix({ purpose, withDetails }) {
    const refs = [];
    const keyPrefix = this.objectKey({ key: `${this.projectId}/sha256/`, purpose });
    let token;
    do {
      const page = await this.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: keyPrefix, ContinuationToken: token })
      );
      refs.push(...(await this.listPage(page, keyPrefix, { purpose, withDetails })));
      token = page.NextContinuationToken;
    } while (token);
    return refs;
  }
  async list({ withDetails = false, includeCoordination = false } = {}) {
    const evidence = await this.listPrefix({ withDetails });
    if (!includeCoordination) return evidence;
    return evidence.concat(await this.listPrefix({ withDetails, purpose: 'coordination' }));
  }
}

class PostgresArtifacts extends ArtifactStore {
  constructor(config, options, pool) {
    super(config, options);
    this.pool = pool;
  }
  query(operation, ...args) {
    return withPostgresOperation(operation, () => this.pool.query(...args));
  }
  async initialize() {
    await this.query('Initialize Postgres artifact store', 'CREATE SCHEMA IF NOT EXISTS factory');
    await this.query(
      'Initialize Postgres artifact store',
      `CREATE TABLE IF NOT EXISTS factory.artifact_objects (
      project_id text NOT NULL, store_id text NOT NULL, digest text NOT NULL,
      bytes bigint NOT NULL, media_type text NOT NULL, body bytea NOT NULL,
      PRIMARY KEY(project_id,store_id,digest))`
    );
  }
  async write(ref, bytes) {
    await this.query(
      'Write retained artifact',
      `INSERT INTO factory.artifact_objects(project_id,store_id,digest,bytes,media_type,body)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [this.projectId, this.id, ref.sha256, ref.bytes, ref.mediaType, bytes]
    );
    verified(ref, await this.read(ref));
  }
  async read(ref) {
    const result = await this.query(
      'Read retained artifact',
      'SELECT body FROM factory.artifact_objects WHERE project_id=$1 AND store_id=$2 AND digest=$3',
      [this.projectId, this.id, ref.sha256]
    );
    requireArtifact(result.rowCount === 1, 'The retained artifact is missing.', 'ARTIFACT_MISSING');
    return result.rows[0].body;
  }
  async delete(ref) {
    await this.query(
      'Delete retained artifact',
      'DELETE FROM factory.artifact_objects WHERE project_id=$1 AND store_id=$2 AND digest=$3',
      [this.projectId, this.id, ref.sha256]
    );
  }
  async list() {
    const result = await this.query(
      'List retained artifacts',
      'SELECT digest,bytes,media_type FROM factory.artifact_objects WHERE project_id=$1 AND store_id=$2',
      [this.projectId, this.id]
    );
    return result.rows.map((row) => reference(this, row.digest, Number(row.bytes), row.media_type));
  }
  async close() {
    await this.pool.end();
  }
}

class GitArtifacts extends ArtifactStore {
  pendingWrite = Promise.resolve();
  constructor(config, options, records) {
    super(config, options);
    this.records = records;
    this.importContext = options.importContext;
    this.cache = new Map();
  }
  write(ref, bytes) {
    const result = this.pendingWrite.then(() => this.writeArtifact(ref, bytes));
    this.pendingWrite = result.catch(() => {});
    return result;
  }
  async writeArtifact(ref, bytes) {
    const key = 'artifact/' + ref.sha256;
    const current = await this.records.get(key);
    if (current) {
      verified(ref, Buffer.from(current.value.body, 'base64'));
      return;
    }
    try {
      await this.records.commit({
        operationId: 'artifact-' + randomUUID(),
        expected: [{ key, revision: null }],
        writes: [{ key, value: { ref, body: bytes.toString('base64') } }],
      });
    } catch (error) {
      if (error.code !== 'STORE_CONFLICT') throw error;
      verified(ref, await this.read(ref));
    }
  }
  async read(ref) {
    if (this.cache.has(ref.sha256)) return Buffer.from(this.cache.get(ref.sha256));
    const current = await this.records.get('artifact/' + ref.sha256);
    requireArtifact(current, 'The retained artifact is missing.', 'ARTIFACT_MISSING');
    const body = verified(ref, Buffer.from(current.value.body, 'base64'));
    if (!this.importContext?.getStore()) this.cache.set(ref.sha256, body);
    return Buffer.from(body);
  }
  async delete(ref) {
    this.cache.delete(ref.sha256);
    const key = 'artifact/' + ref.sha256;
    const current = await this.records.get(key);
    if (current)
      await this.records.commit({
        operationId: 'artifact-delete-' + randomUUID(),
        expected: [{ key, revision: current.revision }],
        writes: [{ key, value: null }],
      });
    const receipts = await this.records.artifactReceipts(ref);
    for (let offset = 0; offset < receipts.length; offset += 99) {
      const selected = receipts.slice(offset, offset + 99);
      await this.records.retireReceipts({
        operationId: 'artifact-retire-' + digest(JSON.stringify(selected)),
        issueId: 'artifact-cleanup',
        deletionId: 'artifact-' + ref.sha256,
        receipts: selected,
      });
    }
  }
  async list() {
    return (await this.records.list('artifact/')).map((record) => record.value.ref);
  }
  async close() {
    await this.records.close?.();
  }
}

async function openPostgresArtifacts(config, options) {
  const store = new PostgresArtifacts(config, options, createFactoryPool(config, options));
  try {
    if (!options.readOnly) await store.initialize();
    return store;
  } catch (error) {
    await store.close();
    throw error;
  }
}

export function testEnvironmentArtifactBucket(root, projectId) {
  return testS3ArtifactConnection({ id: 'environment-s3', kind: 's3' }, { root, projectId });
}

export async function testS3ArtifactConnection(config, options) {
  const store = new S3Artifacts(config, options);
  try {
    await store.probe();
    return { ok: true, message: 'S3 bucket is accessible.' };
  } finally {
    store.client.destroy();
  }
}

export async function openArtifactStore(config, options) {
  if (config.kind === 'files') return new FileArtifacts(config, options);
  if (config.kind === 's3') return new S3Artifacts(config, options);
  if (config.kind === 'postgres') return openPostgresArtifacts(config, options);
  if (config.kind === 'git') {
    const { openRecordStore } = await import('./providers.mjs');
    return new GitArtifacts(config, options, await openRecordStore(config, { ...options, inlinePayloads: true }));
  }
  throw Object.assign(Error('Choose files/Git, S3, or Postgres for artifacts.'), { code: 'STORE_CONFIG' });
}
