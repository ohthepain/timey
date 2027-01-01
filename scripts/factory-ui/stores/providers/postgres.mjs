import { withPostgresRecords } from '../postgres-context.mjs';
import { createFactoryPool, withPostgresOperation } from '../postgres-connection.mjs';
import { checkExpected, verifyReceipt, retireReceipt, storeError } from './records.mjs';
import {
  publishRecordOperation,
  rebuildReferenceIndex,
  referenceSchema,
  referencesForIssue,
  storedAssetCounts,
} from './postgres-references.mjs';

const pendingOperations = `key >= 'operations/' AND key < 'operations0' AND starts_with(key,'operations/')
   AND (value->>'encoding' IS DISTINCT FROM 'json' OR value#>>'{value,status}'='pending')`;
const pendingIndex = 'store_pending_operations';
const prefixIndex = 'store_record_prefix';

// JSONB rejects NUL. Use U+0001 as an escape prefix and keep the JSON fields queried by SQL.
function serializePayload(payload) {
  const json = JSON.stringify(payload);
  if (!json.includes('\\u0000')) return json;
  let hasNul = false;
  const escaped = json.replace(/\\(?:u000[01]|.)/g, (escape) => {
    if (escape === '\\u0000') {
      hasNul = true;
      return '\\u00010';
    }
    return escape === '\\u0001' ? '\\u00011' : escape;
  });
  return hasNul ? '{"escapedNul":true,' + escaped.slice(1) : json;
}

function deserializePayload(payload) {
  if (!payload?.escapedNul) return payload;
  const { escapedNul: _escapedNul, ...rest } = payload;
  const json = JSON.stringify(rest).replace(/\\(?:u0001[01]|.)/g, (escape) => {
    if (escape === '\\u00010') return '\\u0000';
    return escape === '\\u00011' ? '\\u0001' : escape;
  });
  return JSON.parse(json);
}

function deserializeReceiptEntry({ id, receipt }) {
  return { id, receipt: deserializePayload(receipt) };
}

async function ensureRecordIndex(pool, name, columns, predicate = '') {
  const client = await pool.connect();
  const lock = `hashtextextended('factory.${name}', 0)`;
  try {
    await client.query(`SELECT pg_advisory_lock(${lock})`);
    const qualified = 'factory.' + name;
    const { rows } = await client.query('SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)', [
      qualified,
    ]);
    if (rows[0]?.indisvalid) return;
    if (rows.length) await client.query(`DROP INDEX CONCURRENTLY ${qualified}`);
    await client.query(
      `CREATE INDEX CONCURRENTLY ${name} ON factory.store_records (project_id, store_id, ${columns})${predicate}`
    );
  } finally {
    try {
      await client.query(`SELECT pg_advisory_unlock(${lock})`);
    } finally {
      client.release();
    }
  }
}

export async function openPostgresRecords(config, { root, projectId, readOnly }) {
  const pool = createFactoryPool(config, { root });
  const query = (operation, ...args) => withPostgresOperation(operation, () => pool.query(...args));
  try {
    if (!readOnly) {
      await query(
        'Initialize Postgres record store',
        `CREATE SCHEMA IF NOT EXISTS factory;
      CREATE TABLE IF NOT EXISTS factory.store_records (
        project_id text NOT NULL, store_id text NOT NULL, key text NOT NULL,
        revision text NOT NULL, value jsonb NOT NULL, PRIMARY KEY(project_id, store_id, key));
      CREATE TABLE IF NOT EXISTS factory.store_operations (
        project_id text NOT NULL, store_id text NOT NULL, operation_id text NOT NULL,
        receipt jsonb NOT NULL, PRIMARY KEY(project_id, store_id, operation_id));
      CREATE TABLE IF NOT EXISTS factory.store_finished_operations (
        project_id text NOT NULL, store_id text NOT NULL, key text NOT NULL, revision text NOT NULL,
        PRIMARY KEY(project_id, store_id, key));
      ${referenceSchema}`
      );
      await withPostgresOperation('Prepare Postgres record index', () =>
        ensureRecordIndex(pool, prefixIndex, 'key text_pattern_ops')
      );
    }
  } catch (error) {
    await pool.end();
    throw error;
  }
  const scope = [projectId, config.id];
  let pendingIndexReady;
  let writeTail = Promise.resolve();
  let closing;
  function preparePendingOperations() {
    if (readOnly) return;
    pendingIndexReady ??= withPostgresOperation('Prepare pending operation index', () =>
      ensureRecordIndex(pool, pendingIndex, 'key', ' WHERE ' + pendingOperations)
    ).catch((error) => {
      pendingIndexReady = undefined;
      throw error;
    });
    return pendingIndexReady;
  }
  function record(row) {
    return row ? { key: row.key, revision: row.revision, value: deserializePayload(row.value) } : null;
  }
  async function get(target, key) {
    return record(
      (
        await target.query(
          'SELECT key, revision, value FROM factory.store_records WHERE project_id=$1 AND store_id=$2 AND key=$3',
          [...scope, key]
        )
      ).rows[0]
    );
  }
  async function getMany(target, keys) {
    if (!keys.length) return [];
    const { rows } = await target.query(
      'SELECT key, revision, value FROM factory.store_records WHERE project_id=$1 AND store_id=$2 AND key=ANY($3::text[])',
      [...scope, keys]
    );
    const found = new Map(rows.map((row) => [row.key, record(row)]));
    return keys.map((key) => found.get(key) ?? null);
  }
  async function list(target, prefix) {
    return (
      await target.query(
        `SELECT key, revision, value FROM factory.store_records
      WHERE project_id=$1 AND store_id=$2 AND starts_with(key,$3) ORDER BY key`,
        [...scope, prefix]
      )
    ).rows.map(record);
  }
  async function listNamespaces(target, prefixes) {
    if (!prefixes.length) return [];
    const { rows } = await target.query(
      `SELECT namespaces.prefix, r.key, r.revision, r.value
       FROM unnest($3::text[]) AS namespaces(prefix)
       JOIN factory.store_records AS r
         ON r.project_id=$1 AND r.store_id=$2
         AND r.key ~>=~ namespaces.prefix AND r.key ~<~ (left(namespaces.prefix, -1) || '0')
       ORDER BY r.key USING ~<~`,
      [...scope, prefixes]
    );
    return rows.map((row) => ({ prefix: row.prefix, record: record(row) }));
  }
  async function operation(target, id) {
    return deserializePayload(
      (
        await target.query(
          'SELECT receipt FROM factory.store_operations WHERE project_id=$1 AND store_id=$2 AND operation_id=$3',
          [...scope, id]
        )
      ).rows[0]?.receipt ?? null
    );
  }
  async function transaction(label, begin, work) {
    const client = await withPostgresOperation(label, () => pool.connect());
    try {
      await client.query(begin);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  async function visitPages(client, statement, visit, params = []) {
    let after = '';
    for (;;) {
      const { rows } = await client.query(statement, [...scope, after, ...params]);
      if (!rows.length) return;
      for (const row of rows) await visit(row);
      after = rows.at(-1).id;
    }
  }
  const readPageSize = readOnly ? 64 : 16;
  function visitPrefix(client, prefix, visit) {
    return visitPages(
      client,
      `SELECT key AS id,key,revision,value FROM factory.store_records
       WHERE project_id=$1 AND store_id=$2 AND key ~>~ $3 AND starts_with(key,$4)
       ORDER BY key USING ~<~ LIMIT ${readPageSize}`,
      (row) => visit(record(row)),
      [prefix]
    );
  }
  async function scanRetained(client, { visitRecord, visitReceipt }) {
    await visitPrefix(client, '', visitRecord);
    await visitPages(
      client,
      `SELECT operation_id AS id,receipt FROM factory.store_operations
       WHERE project_id=$1 AND store_id=$2 AND operation_id>$3 ORDER BY operation_id LIMIT ${readPageSize}`,
      (row) => visitReceipt(deserializeReceiptEntry(row))
    );
    return { records: [], receipts: [] };
  }
  async function readRetained(client) {
    const records = await list(client, '');
    const receipts = (
      await client.query(
        'SELECT operation_id AS id,receipt FROM factory.store_operations WHERE project_id=$1 AND store_id=$2 ORDER BY operation_id',
        scope
      )
    ).rows.map(deserializeReceiptEntry);
    return { records, receipts };
  }
  async function checkOperation(client, request) {
    const { rows } = await client.query(
      `SELECT (SELECT receipt FROM factory.store_operations
                WHERE project_id=$1 AND store_id=$2 AND operation_id=$3) AS receipt,
              (SELECT coalesce(jsonb_object_agg(key,revision),'{}'::jsonb) FROM factory.store_records
                WHERE project_id=$1 AND store_id=$2 AND key=ANY($4::text[])) AS revisions`,
      [...scope, request.operationId, request.expected?.map(({ key }) => key) ?? []]
    );
    const prior = deserializePayload(rows[0]?.receipt);
    if (prior) return verifyReceipt(prior, request.inputDigest);
    const revisions = new Map(Object.entries(rows[0]?.revisions ?? {}).map(([key, revision]) => [key, { revision }]));
    checkExpected(request.expected ?? [], revisions);
    return null;
  }
  function writeOperation(label, request, retire) {
    if (closing) return Promise.reject(storeError('STORE_UNAVAILABLE', 'The Postgres record store is closed.'));
    const write = writeTail.then(() =>
      transaction(label, 'BEGIN', async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(scope)]);
        const prior = await checkOperation(client, request);
        if (prior) return prior;
        const writes = request.writes ?? [];
        const references = writes.map(({ key }, index) => ({
          kind: 'record',
          sourceId: key,
          projection: request.projection?.[index],
        }));
        if (retire) references.push(...(await retire(client)));
        if (request.receiptProjection)
          references.push({ kind: 'receipt', sourceId: request.operationId, projection: request.receiptProjection });
        await publishRecordOperation(client, scope, {
          operationId: request.operationId,
          receipt: serializePayload(request.receipt),
          records: writes.map(({ key, record }) => ({
            key,
            revision: record?.revision ?? null,
            value: record ? serializePayload(record.value) : null,
          })),
          references,
        });
        return request.receipt;
      })
    );
    writeTail = write.catch(() => {});
    return write;
  }
  return {
    inlineLimit: 1_048_576,
    receipt: (id) => withPostgresOperation('Read Factory store receipt', () => operation(pool, id)),
    retainedPayloads(visitors) {
      return transaction('Scan retained store payloads', 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', (client) =>
        visitors ? scanRetained(client, visitors) : readRetained(client)
      );
    },
    retainedIssuePayloads(issueId, visitBatch) {
      return transaction(
        'Scan retained issue payloads',
        'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
        async (client) => {
          let after = ['', ''];
          for (;;) {
            const page = await referencesForIssue(client, scope, issueId, after);
            if (!page.length) return;
            for (let offset = 0; offset < page.length; offset += 4) {
              await visitBatch(
                page.slice(offset, offset + 4).map((source) => ({
                  record: record(source.key ? source : null),
                  receipt: source.receipt && deserializeReceiptEntry({ id: source.source_id, receipt: source.receipt }),
                }))
              );
            }
            after = [page.at(-1).kind, page.at(-1).source_id];
          }
        }
      );
    },
    assetCounts: (assets) =>
      withPostgresOperation('Count retained artifact references', () => storedAssetCounts(pool, projectId, assets)),
    async releasedArtifactUploads(limit) {
      const { rows } = await query(
        'List released artifact uploads',
        `SELECT upload.key,upload.revision,upload.value FROM factory.store_records AS upload
         WHERE upload.project_id=$1 AND upload.store_id=$2
         AND upload.key>='artifact-uploads/' AND upload.key<'artifact-uploads0'
         AND upload.value#>>'{value,released}'='true'
         AND NOT EXISTS (
           SELECT 1 FROM factory.store_asset_counts AS counts
           WHERE counts.project_id=$1 AND counts.ref_count>0
           AND counts.asset_id=(upload.value#>>'{value,sha256}') || ':' || (upload.value#>>'{value,bytes}')
         ) ORDER BY upload.key LIMIT $3`,
        [...scope, limit]
      );
      return rows.map(record);
    },
    rebuildRetentionIndex: (scan) =>
      transaction('Rebuild artifact retention index', 'BEGIN', (client) => rebuildReferenceIndex(client, scope, scan)),
    retireReceipts(request) {
      return writeOperation('Retire Factory store receipts', request, async (client) => {
        for (const item of request.receipts) {
          const retired = retireReceipt(await operation(client, item.id), item, request);
          await client.query(
            'UPDATE factory.store_operations SET receipt=$4::jsonb WHERE project_id=$1 AND store_id=$2 AND operation_id=$3',
            [...scope, item.id, serializePayload(retired)]
          );
        }
        return request.receipts.map(({ id }) => ({ kind: 'receipt', sourceId: id }));
      });
    },
    readSnapshot(read) {
      return transaction('Read Factory store snapshot', 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', (client) =>
        read({
          get: (key) => get(client, key),
          getMany: (keys) => getMany(client, keys),
          listNamespaces: (prefixes) => listNamespaces(client, prefixes),
          list: (prefix) => list(client, prefix),
          visit: (prefix, visit) => visitPrefix(client, prefix, visit),
        })
      );
    },
    get: (key) =>
      withPostgresRecords([key], () => withPostgresOperation('Read Factory store record', () => get(pool, key))),
    getMany: (keys) =>
      withPostgresRecords(keys, () => withPostgresOperation('Read Factory store records', () => getMany(pool, keys))),
    list: (prefix) =>
      withPostgresRecords([prefix], () =>
        withPostgresOperation('List Factory store records', () => list(pool, prefix))
      ),
    async bossMessageVersion() {
      const { rows } = await query(
        'Check Boss inbox revision',
        `SELECT md5(coalesce(string_agg(length(key)::text || ':' || key || length(revision)::text || ':' || revision,
          '' ORDER BY key USING ~<~), '')) AS version
         FROM factory.store_records WHERE project_id=$1 AND store_id=$2
         AND key ~>=~ 'boss/messages/' AND key ~<~ 'boss/messages0'`,
        scope
      );
      return rows[0].version;
    },
    async listBossMessages({ pendingStatus, recipient } = {}) {
      const filter = pendingStatus
        ? `value#>>'{value,type}'='status-request'
           AND COALESCE(value#>'{value,outcome}', 'null'::jsonb) IN ('null', 'false', '0', '""')`
        : recipient && "value#>ARRAY['value','scope',$3] = to_jsonb($4::text)";
      const { rows } = await query(
        'List Boss messages',
        `SELECT key, revision, value FROM factory.store_records
         WHERE project_id=$1 AND store_id=$2 AND key ~>=~ 'boss/messages/' AND key ~<~ 'boss/messages0'
         ${filter ? `AND (value->>'encoding' IS DISTINCT FROM 'json' OR (${filter}))` : ''}
         ORDER BY key USING ~<~`,
        recipient ? [...scope, recipient.key, recipient.id] : scope
      );
      return rows.map(record);
    },
    preparePendingOperations,
    async listPendingOperations() {
      await preparePendingOperations();
      const { rows } = await query(
        'List pending Factory operations',
        `SELECT key, revision, value FROM factory.store_records
         WHERE project_id=$1 AND store_id=$2 AND ${pendingOperations}
         ${
           readOnly
             ? ''
             : `AND NOT EXISTS (
           SELECT 1 FROM factory.store_finished_operations AS finished
           WHERE finished.project_id=$1 AND finished.store_id=$2 AND finished.key=store_records.key
             AND finished.revision=store_records.revision
         )`
         }
         ORDER BY key`,
        scope
      );
      return rows.map(record);
    },
    async rememberFinishedOperations(entries) {
      if (!entries.length || readOnly) return;
      await query(
        'Remember finished Factory operations',
        `INSERT INTO factory.store_finished_operations(project_id,store_id,key,revision)
         SELECT $1,$2,entry.key,entry.revision FROM unnest($3::text[],$4::text[]) AS entry(key,revision)
         ON CONFLICT(project_id,store_id,key) DO UPDATE SET revision=EXCLUDED.revision`,
        [...scope, entries.map(({ key }) => key), entries.map(({ revision }) => revision)]
      );
    },
    commit(request) {
      return withPostgresRecords(
        (request.writes ?? []).map(({ key }) => key),
        () => writeOperation('Commit Factory store records', request)
      );
    },
    close() {
      closing ??= writeTail.then(() => pool.end());
      return closing;
    },
  };
}
