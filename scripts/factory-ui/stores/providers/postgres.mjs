import { createFactoryPool, withPostgresOperation } from '../postgres-connection.mjs';
import { checkExpected, verifyReceipt, retireReceipt, storeError } from './records.mjs';
import {
  rebuildReferenceIndex,
  referenceSchema,
  referencesForIssue,
  storedAssetCounts,
  updateReferences,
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
  function writeOperation(label, request, change) {
    if (closing) return Promise.reject(storeError('STORE_UNAVAILABLE', 'The Postgres record store is closed.'));
    const write = writeTail.then(() =>
      transaction(label, 'BEGIN', async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(scope)]);
        const prior = await operation(client, request.operationId);
        if (prior) return verifyReceipt(prior, request.inputDigest);
        await change(client);
        await client.query(
          'INSERT INTO factory.store_operations(project_id,store_id,operation_id,receipt) VALUES($1,$2,$3,$4::jsonb)',
          [...scope, request.operationId, serializePayload(request.receipt)]
        );
        if (request.receiptProjection)
          await updateReferences(client, scope, 'receipt', request.operationId, request.receiptProjection);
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
          await updateReferences(client, scope, 'receipt', item.id, null);
        }
      });
    },
    readSnapshot(read) {
      return transaction('Read Factory store snapshot', 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', (client) =>
        read({
          get: (key) => get(client, key),
          getMany: (keys) => getMany(client, keys),
          list: (prefix) => list(client, prefix),
          visit: (prefix, visit) => visitPrefix(client, prefix, visit),
        })
      );
    },
    get: (key) => withPostgresOperation('Read Factory store record', () => get(pool, key)),
    getMany: (keys) => withPostgresOperation('Read Factory store records', () => getMany(pool, keys)),
    list: (prefix) => withPostgresOperation('List Factory store records', () => list(pool, prefix)),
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
      return writeOperation('Commit Factory store records', request, async (client) => {
        const rows = await client.query(
          'SELECT key, revision, value FROM factory.store_records WHERE project_id=$1 AND store_id=$2 AND key=ANY($3::text[])',
          [...scope, request.expected.map((item) => item.key)]
        );
        checkExpected(request.expected, new Map(rows.rows.map((row) => [row.key, record(row)])));
        for (const [index, { key, record: next }] of request.writes.entries()) {
          if (next)
            await client.query(
              `INSERT INTO factory.store_records(project_id,store_id,key,revision,value) VALUES($1,$2,$3,$4,$5::jsonb)
             ON CONFLICT(project_id,store_id,key) DO UPDATE SET revision=EXCLUDED.revision,value=EXCLUDED.value`,
              [...scope, key, next.revision, serializePayload(next.value)]
            );
          else
            await client.query('DELETE FROM factory.store_records WHERE project_id=$1 AND store_id=$2 AND key=$3', [
              ...scope,
              key,
            ]);
          await updateReferences(client, scope, 'record', key, request.projection[index]);
        }
      });
    },
    close() {
      closing ??= writeTail.then(() => pool.end());
      return closing;
    },
  };
}
