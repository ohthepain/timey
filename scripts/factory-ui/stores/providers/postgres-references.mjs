export const referenceSchema = `
  CREATE TABLE IF NOT EXISTS factory.store_reference_sources (
    project_id text NOT NULL, store_id text NOT NULL, kind text NOT NULL,
    source_id text NOT NULL, issue_ids text[] NOT NULL,
    PRIMARY KEY (project_id, store_id, kind, source_id)
  );
  CREATE INDEX IF NOT EXISTS store_reference_source_issues
    ON factory.store_reference_sources USING gin (issue_ids);
  CREATE TABLE IF NOT EXISTS factory.store_asset_references (
    project_id text NOT NULL, store_id text NOT NULL, kind text NOT NULL,
    source_id text NOT NULL, asset_id text NOT NULL,
    PRIMARY KEY (project_id, store_id, kind, source_id, asset_id)
  );
  CREATE TABLE IF NOT EXISTS factory.store_asset_counts (
    project_id text NOT NULL, asset_id text NOT NULL,
    ref_count bigint NOT NULL CHECK (ref_count >= 0),
    PRIMARY KEY (project_id, asset_id)
  );`;

export async function publishRecordOperation(client, scope, { operationId, receipt, records, references }) {
  await client.query(
    `WITH writes AS (
       SELECT * FROM unnest($5::text[],$6::text[],$7::jsonb[]) AS entries(key,revision,value)
     ), removed_records AS (
       DELETE FROM factory.store_records AS stored USING writes
       WHERE stored.project_id=$1 AND stored.store_id=$2 AND stored.key=writes.key AND writes.revision IS NULL
     ), saved_records AS (
       INSERT INTO factory.store_records(project_id,store_id,key,revision,value)
       SELECT $1,$2,key,revision,value FROM writes WHERE revision IS NOT NULL
       ON CONFLICT(project_id,store_id,key) DO UPDATE SET revision=EXCLUDED.revision,value=EXCLUDED.value
     ), saved_receipt AS (
       INSERT INTO factory.store_operations(project_id,store_id,operation_id,receipt) VALUES($1,$2,$3,$4::jsonb)
     ), sources AS (
       SELECT * FROM jsonb_to_recordset($8::jsonb) AS source(kind text,source_id text,issues text[],assets text[])
     ), removed_sources AS (
       DELETE FROM factory.store_reference_sources AS stored USING sources
       WHERE stored.project_id=$1 AND stored.store_id=$2 AND stored.kind=sources.kind
         AND stored.source_id=sources.source_id AND cardinality(sources.issues)=0
     ), saved_sources AS (
       INSERT INTO factory.store_reference_sources(project_id,store_id,kind,source_id,issue_ids)
       SELECT $1,$2,kind,source_id,issues FROM sources WHERE cardinality(issues)>0
       ON CONFLICT(project_id,store_id,kind,source_id) DO UPDATE SET issue_ids=EXCLUDED.issue_ids
       WHERE store_reference_sources.issue_ids IS DISTINCT FROM EXCLUDED.issue_ids
     ), removed AS (
       DELETE FROM factory.store_asset_references AS stored USING sources
       WHERE stored.project_id=$1 AND stored.store_id=$2 AND stored.kind=sources.kind
         AND stored.source_id=sources.source_id AND NOT (stored.asset_id=ANY(sources.assets))
       RETURNING stored.asset_id
     ), added AS (
       INSERT INTO factory.store_asset_references(project_id,store_id,kind,source_id,asset_id)
       SELECT $1,$2,kind,source_id,unnest(assets) FROM sources
       ON CONFLICT DO NOTHING RETURNING asset_id
     ), deltas AS (
       SELECT asset_id, -1 AS delta FROM removed UNION ALL SELECT asset_id, 1 FROM added
     ), changes AS (
       SELECT asset_id,sum(delta) AS delta FROM deltas GROUP BY asset_id HAVING sum(delta)<>0
     ), locked AS (
       SELECT c.asset_id FROM factory.store_asset_counts AS c JOIN changes USING(asset_id)
       WHERE c.project_id=$1 ORDER BY c.asset_id FOR UPDATE OF c
     ), changed AS (
       UPDATE factory.store_asset_counts AS c SET ref_count=c.ref_count+changes.delta
       FROM changes JOIN locked USING(asset_id)
       WHERE c.project_id=$1 AND c.asset_id=changes.asset_id RETURNING c.asset_id
     )
     INSERT INTO factory.store_asset_counts(project_id,asset_id,ref_count)
     SELECT $1,asset_id,delta FROM changes WHERE delta>0 AND asset_id NOT IN (SELECT asset_id FROM changed)
     ORDER BY asset_id ON CONFLICT(project_id,asset_id)
     DO UPDATE SET ref_count=factory.store_asset_counts.ref_count+EXCLUDED.ref_count`,
    [
      ...scope,
      operationId,
      receipt,
      records.map(({ key }) => key),
      records.map(({ revision }) => revision),
      records.map(({ value }) => value),
      JSON.stringify(
        references.map(({ kind, sourceId, projection }) => ({
          kind,
          source_id: sourceId,
          ...(projection ?? { issues: [], assets: [] }),
        }))
      ),
    ]
  );
}

export async function referencesForIssue(client, scope, issueId, after) {
  const { rows } = await client.query(
    `SELECT source.kind, source.source_id, record.key, record.revision, record.value, operation.receipt
     FROM factory.store_reference_sources AS source
     LEFT JOIN factory.store_records AS record
       ON source.kind='record' AND record.project_id=$1 AND record.store_id=$2 AND record.key=source.source_id
     LEFT JOIN factory.store_operations AS operation
       ON source.kind='receipt' AND operation.project_id=$1 AND operation.store_id=$2
       AND operation.operation_id=source.source_id
     WHERE source.project_id=$1 AND source.store_id=$2 AND source.issue_ids @> ARRAY[$3]::text[]
     AND (source.kind,source.source_id)>($4,$5)
     ORDER BY source.kind,source.source_id LIMIT 16`,
    [...scope, issueId, ...after]
  );
  return rows;
}

export async function storedAssetCounts(client, projectId, assets) {
  const { rows } = await client.query(
    `SELECT asset_id,ref_count FROM factory.store_asset_counts WHERE project_id=$1 AND asset_id=ANY($2::text[])`,
    [projectId, assets]
  );
  return new Map(rows.map(({ asset_id, ref_count }) => [asset_id, Number(ref_count)]));
}

export async function rebuildReferenceIndex(client, scope, scan) {
  await client.query(`CREATE TEMP TABLE retention_backfill (
    kind text NOT NULL, source_id text NOT NULL, issues text[] NOT NULL, assets text[] NOT NULL
  ) ON COMMIT DROP`);
  let pending = [];
  async function flush() {
    if (!pending.length) return;
    await client.query(
      `INSERT INTO retention_backfill
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS entries(kind text,source_id text,issues text[],assets text[])`,
      [JSON.stringify(pending)]
    );
    pending = [];
  }
  await scan(async (kind, source_id, { issues, assets }) => {
    if (!issues.length && !assets.length) return;
    pending.push({ kind, source_id, issues, assets });
    if (pending.length >= 128) await flush();
  });
  await flush();
  await client.query('DELETE FROM factory.store_reference_sources WHERE project_id=$1 AND store_id=$2', scope);
  await client.query('DELETE FROM factory.store_asset_references WHERE project_id=$1 AND store_id=$2', scope);
  await client.query(
    `INSERT INTO factory.store_reference_sources
     SELECT $1,$2,kind,source_id,issues FROM retention_backfill WHERE cardinality(issues)>0`,
    scope
  );
  await client.query(
    `INSERT INTO factory.store_asset_references
     SELECT DISTINCT $1,$2,kind,source_id,unnest(assets) FROM retention_backfill`,
    scope
  );
  await client.query('DELETE FROM factory.store_asset_counts WHERE project_id=$1', [scope[0]]);
  await client.query(
    `INSERT INTO factory.store_asset_counts
     SELECT project_id,asset_id,count(*) FROM factory.store_asset_references
     WHERE project_id=$1 GROUP BY project_id,asset_id`,
    [scope[0]]
  );
}
