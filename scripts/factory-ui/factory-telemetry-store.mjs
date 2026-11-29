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
CREATE INDEX IF NOT EXISTS telemetry_sample_range ON factory.telemetry_sample (project, sampled_at);
CREATE INDEX IF NOT EXISTS telemetry_event_range ON factory.telemetry_issue_event (project, happened_at);
CREATE INDEX IF NOT EXISTS telemetry_test_range ON factory.telemetry_ci_test (project, happened_at);
CREATE INDEX IF NOT EXISTS telemetry_attempt_range ON factory.telemetry_ci_attempt (project, happened_at);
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

    async attemptKnown(run, attempt) {
      const { rows } = await pool.query(
        `SELECT (payload->>'complete')::boolean AS complete FROM factory.telemetry_ci_attempt
       WHERE project = $1 AND run = $2 AND attempt = $3`,
        [project, run, attempt]
      );
      return rows[0]?.complete;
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

    async metrics(from, until) {
      const limit = [project, from, until];
      const width = Math.max(60_000, Math.ceil((Date.parse(until) - Date.parse(from)) / 600 / 60_000) * 60_000);
      const [heap, work, activity, failures] = await Promise.all([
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
      ]);
      return { width, heap: heap.rows, work: work.rows, activity: activity.rows, failures: failures.rows };
    },

    close() {
      return pool.end();
    },
  };
}
