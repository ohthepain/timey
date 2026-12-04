const schema = `
CREATE SCHEMA IF NOT EXISTS factory;
CREATE TABLE IF NOT EXISTS factory.telemetry_start (
  project text PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS factory.telemetry_sample (
  project text NOT NULL,
  runner text NOT NULL,
  sampled_at timestamptz NOT NULL,
  name text NOT NULL,
  heap bigint NOT NULL,
  actions jsonb NOT NULL,
  PRIMARY KEY (project, runner, sampled_at)
);
CREATE TABLE IF NOT EXISTS factory.telemetry_issue_event (
  project text NOT NULL,
  issue text NOT NULL,
  kind text NOT NULL,
  happened_at timestamptz NOT NULL,
  PRIMARY KEY (project, issue, kind, happened_at)
);
CREATE TABLE IF NOT EXISTS factory.telemetry_ci_attempt (
  project text NOT NULL,
  run bigint NOT NULL,
  attempt integer NOT NULL,
  happened_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (project, run, attempt)
);
CREATE TABLE IF NOT EXISTS factory.telemetry_ci_test (
  project text NOT NULL,
  run bigint NOT NULL,
  attempt integer NOT NULL,
  execution text NOT NULL,
  happened_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (project, run, attempt, execution)
);
CREATE TABLE IF NOT EXISTS factory.telemetry_local_failure (
  project text NOT NULL,
  test_id text NOT NULL,
  snapshot text NOT NULL,
  suite text NOT NULL,
  name text NOT NULL,
  first_seen timestamptz NOT NULL,
  PRIMARY KEY (project, test_id, snapshot)
);
CREATE TABLE IF NOT EXISTS factory.telemetry_local_failure_observation (
  project text NOT NULL,
  test_id text NOT NULL,
  snapshot text NOT NULL,
  execution text NOT NULL,
  happened_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (project, test_id, snapshot, execution),
  FOREIGN KEY (project, test_id, snapshot)
    REFERENCES factory.telemetry_local_failure(project, test_id, snapshot) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS factory.telemetry_merge_conflict (
  project text NOT NULL,
  branch text NOT NULL,
  candidate text NOT NULL,
  target text NOT NULL,
  happened_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project, branch, candidate, target)
);
CREATE INDEX IF NOT EXISTS telemetry_merge_conflict_range ON factory.telemetry_merge_conflict (project, happened_at);
CREATE TABLE IF NOT EXISTS factory.telemetry_ci_scan (
  project text NOT NULL,
  repository text NOT NULL,
  started_at timestamptz NOT NULL,
  history_at timestamptz NOT NULL,
  PRIMARY KEY (project, repository)
);
CREATE INDEX IF NOT EXISTS telemetry_sample_range ON factory.telemetry_sample (project, sampled_at);
CREATE INDEX IF NOT EXISTS telemetry_event_range ON factory.telemetry_issue_event (project, happened_at);
CREATE INDEX IF NOT EXISTS telemetry_test_range ON factory.telemetry_ci_test (project, happened_at);
CREATE INDEX IF NOT EXISTS telemetry_attempt_range ON factory.telemetry_ci_attempt (project, happened_at);
CREATE INDEX IF NOT EXISTS telemetry_local_failure_observation_range
  ON factory.telemetry_local_failure_observation (project, happened_at);
`;

async function transaction(pool, perform) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await perform(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function createFactoryTelemetryStore(pool, project) {
  return {
    async init() {
      return transaction(pool, async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(1835220141)');
        await client.query(schema);
        await client.query('INSERT INTO factory.telemetry_start(project) VALUES ($1) ON CONFLICT DO NOTHING', [
          project,
        ]);
        const { rows } = await client.query('SELECT started_at FROM factory.telemetry_start WHERE project = $1', [
          project,
        ]);
        return rows[0].started_at.toISOString();
      });
    },

    async sample({ runner, at, name, heap, actions }) {
      await pool.query(
        `INSERT INTO factory.telemetry_sample (project, runner, sampled_at, name, heap, actions)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (project, runner, sampled_at)
       DO UPDATE SET heap = EXCLUDED.heap, actions = EXCLUDED.actions`,
        [project, runner, at, name, heap, JSON.stringify(actions)]
      );
    },

    async issueEvents(events, since) {
      await pool.query(
        `INSERT INTO factory.telemetry_issue_event
       SELECT $1, issue, kind, at FROM jsonb_to_recordset($2) AS e(issue text, kind text, at timestamptz)
       WHERE at >= $3 ON CONFLICT DO NOTHING`,
        [project, JSON.stringify(events), since]
      );
    },

    async scanCI(repository, now, collect) {
      const key = JSON.stringify(['factory-ci', project, repository]);
      const client = await pool.connect();
      let locked = false;
      let discard = false;
      try {
        const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
        locked = rows[0].locked;
        if (!locked) return;
        const { rows: scans } = await client.query(
          `INSERT INTO factory.telemetry_ci_scan AS scan VALUES ($1, $2, $3, $3)
           ON CONFLICT (project, repository) DO UPDATE SET
             started_at = EXCLUDED.started_at,
             history_at = CASE WHEN scan.history_at <= EXCLUDED.started_at - interval '6 hours'
                               THEN EXCLUDED.started_at ELSE scan.history_at END
           WHERE scan.started_at <= EXCLUDED.started_at - interval '5 minutes'
           RETURNING history_at = started_at AS history`,
          [project, repository, new Date(now).toISOString()]
        );
        if (scans.length) await collect(scans[0].history);
      } finally {
        if (locked)
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(() => {
            discard = true;
          });
        client.release(discard);
      }
    },

    async attemptKnown(run, attempt, retryAfter) {
      const { rows } = await pool.query(
        `SELECT (payload->>'complete')::boolean OR (payload->>'checkedAt')::timestamptz > $4 AS known
       FROM factory.telemetry_ci_attempt
       WHERE project = $1 AND run = $2 AND attempt = $3`,
        [project, run, attempt, retryAfter]
      );
      return rows[0]?.known;
    },

    async importAttempt({ run, attempt, at, tests, ...summary }) {
      await transaction(pool, async (client) => {
        const key = [project, run, attempt, at];
        await client.query(
          `INSERT INTO factory.telemetry_ci_attempt (project, run, attempt, happened_at, payload) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (project, run, attempt) DO UPDATE SET payload = EXCLUDED.payload
         WHERE NOT (factory.telemetry_ci_attempt.payload->>'complete')::boolean`,
          [...key, JSON.stringify(summary)]
        );
        await client.query(
          `INSERT INTO factory.telemetry_ci_test (project, run, attempt, execution, happened_at, payload)
         SELECT $1, $2, $3, result->>'execution', $4, result
         FROM jsonb_array_elements($5) result ON CONFLICT DO NOTHING`,
          [...key, JSON.stringify(tests)]
        );
      });
    },

    async tests(from, until) {
      const limit = [project, from, until];
      const [results, gaps] = await Promise.all([
        pool.query(
          `SELECT run, attempt, happened_at AS at, payload FROM factory.telemetry_ci_test
         WHERE project = $1 AND happened_at >= $2 AND happened_at < $3
         ORDER BY happened_at, run, attempt, execution`,
          limit
        ),
        pool.query(
          `SELECT run, attempt, happened_at AS at, payload FROM factory.telemetry_ci_attempt
         WHERE project = $1 AND happened_at >= $2 AND happened_at < $3
         AND NOT (payload->>'complete')::boolean ORDER BY happened_at DESC`,
          limit
        ),
      ]);
      return { executions: results.rows, gaps: gaps.rows };
    },

    async recordLocalFailure(observation) {
      await transaction(pool, async (client) => {
        const group = [project, observation.testId, observation.snapshot];
        await client.query(
          `INSERT INTO factory.telemetry_local_failure
            (project, test_id, snapshot, suite, name, first_seen)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
          [...group, observation.suite, observation.name, observation.at]
        );
        await client.query(
          `INSERT INTO factory.telemetry_local_failure_observation
            (project, test_id, snapshot, execution, happened_at, payload)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
          [...group, observation.execution, observation.at, JSON.stringify(observation)]
        );
      });
    },

    async localFailures(from, until) {
      const { rows } = await pool.query(
        `SELECT failure.test_id AS id, failure.snapshot, failure.suite, failure.name,
           observation.happened_at AS at, observation.payload
         FROM factory.telemetry_local_failure failure
         JOIN factory.telemetry_local_failure_observation observation
           USING (project, test_id, snapshot)
         WHERE failure.project = $1 AND observation.happened_at >= $2 AND observation.happened_at < $3
         ORDER BY observation.happened_at DESC`,
        [project, from, until]
      );
      return rows;
    },

    async recordMergeConflict({ branch, head, target }) {
      await pool.query(
        `INSERT INTO factory.telemetry_merge_conflict (project, branch, candidate, target)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [project, branch, head, target]
      );
    },

    async metrics(from, until) {
      const limit = [project, from, until];
      const width = Math.max(60_000, Math.ceil((Date.parse(until) - Date.parse(from)) / 600 / 60_000) * 60_000);
      const [heap, work, activity, failures, mergeConflicts] = await Promise.all([
        pool.query(
          `SELECT runner, name, sampled_at AS at, heap FROM factory.telemetry_sample
         WHERE project = $1 AND sampled_at >= $2 AND sampled_at < $3 ORDER BY sampled_at`,
          limit
        ),
        pool.query(
          `WITH counts AS (
           SELECT sampled_at, count(DISTINCT action->>'id') AS actions, count(DISTINCT issue) AS issues
           FROM factory.telemetry_sample
           LEFT JOIN LATERAL jsonb_array_elements(actions) AS items(action) ON true
           LEFT JOIN LATERAL jsonb_array_elements_text(action->'issues') AS refs(issue) ON true
           WHERE project = $1 AND sampled_at >= $2 AND sampled_at < $3 GROUP BY sampled_at
         ) SELECT floor(extract(epoch FROM sampled_at) * 1000 / $4) * $4 AS at,
           max(actions) AS actions, max(issues) AS issues FROM counts GROUP BY 1 ORDER BY 1`,
          [...limit, width]
        ),
        pool.query(
          `SELECT floor(extract(epoch FROM happened_at) * 1000 / $4) * $4 AS at, kind, count(*) AS count
         FROM factory.telemetry_issue_event WHERE project = $1 AND happened_at >= $2 AND happened_at < $3
         GROUP BY 1, kind ORDER BY 1`,
          [...limit, width]
        ),
        pool.query(
          `SELECT floor(extract(epoch FROM happened_at) * 1000 / $4) * $4 AS at, count(*) AS count
         FROM factory.telemetry_ci_test WHERE project = $1 AND happened_at >= $2 AND happened_at < $3
         AND payload->>'status' = 'failed' GROUP BY 1 ORDER BY 1`,
          [...limit, width]
        ),
        pool.query(
          `SELECT floor(extract(epoch FROM happened_at) * 1000 / $4) * $4 AS at, count(*) AS count
         FROM factory.telemetry_merge_conflict WHERE project = $1 AND happened_at >= $2 AND happened_at < $3
         GROUP BY 1 ORDER BY 1`,
          [...limit, width]
        ),
      ]);
      return {
        width,
        heap: heap.rows,
        work: work.rows,
        activity: activity.rows,
        failures: failures.rows,
        mergeConflicts: mergeConflicts.rows,
      };
    },

    close() {
      return pool.end();
    },
  };
}
