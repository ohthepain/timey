import assert from 'node:assert/strict';

const steps = 12;
const summary = 'x'.repeat(1024 * 1024);
const evidence = Buffer.alloc(64 * 1024, 0x64);
const runnerFor = (id) => (id % 5 === 1 ? 1 : 0);
const changes = (id) => id % 5 === 0;

export async function seed(client, count) {
  await client.query(`
    DROP TABLE IF EXISTS bench_completions, bench_evidence, bench_checkpoints, bench_issues;
    CREATE TABLE bench_issues (id int PRIMARY KEY, owner int, revision int NOT NULL, history jsonb NOT NULL);
    CREATE TABLE bench_checkpoints (id int REFERENCES bench_issues, step int, PRIMARY KEY (id, step));
    CREATE TABLE bench_completions (id int PRIMARY KEY REFERENCES bench_issues);
    CREATE TABLE bench_evidence (id int PRIMARY KEY REFERENCES bench_issues, body bytea NOT NULL);
  `);
  await client.query(
    `INSERT INTO bench_issues
     SELECT id, NULL, 1, jsonb_build_object('issueId', id, 'revision', 1, 'summary', $2::text)
     FROM generate_series(0, $1::int - 1) id`,
    [count, summary]
  );
}

async function write(client, sql, values) {
  assert.equal((await client.query(sql, values)).rowCount, 1);
}

async function checkpointLoop(id, run) {
  const owner = runnerFor(id);
  await run('critical', 'start', (client) =>
    write(client, 'UPDATE bench_issues SET owner = $2 WHERE id = $1 AND owner IS NULL', [id, owner])
  );
  for (let step = 1; step <= steps; step++) {
    await run('critical', 'ownership', async (client) => {
      const { rows } = await client.query('SELECT owner FROM bench_issues WHERE id = $1', [id]);
      assert.equal(rows[0].owner, owner);
    });
    await run('critical', 'checkpoint', (client) =>
      write(client, 'INSERT INTO bench_checkpoints VALUES ($1, $2)', [id, step])
    );
  }
  await run('critical', 'finish', (client) =>
    write(client, 'INSERT INTO bench_completions SELECT id FROM bench_issues WHERE id = $1 AND owner = $2', [id, owner])
  );
}

async function refreshLoop(id, count, run) {
  let cached = {};
  for (let round = 0; round < 4; round++) {
    if (round === 2 && changes(id)) {
      await run('critical', 'change', (client) =>
        write(
          client,
          "UPDATE bench_issues SET revision = 2, history = jsonb_set(history, '{revision}', '2') WHERE id = $1",
          [id]
        )
      );
    }
    await run('routine', 'queue', async (client) => {
      const { rows } = await client.query('SELECT id, owner, revision FROM bench_issues ORDER BY id');
      assert.equal(rows.length, count);
      assert.equal(rows[id].id, id);
    });
    await run('routine', 'status', async (client) => {
      const { rows } = await client.query('SELECT revision FROM bench_issues WHERE id = $1', [id]);
      const { revision } = rows[0];
      if (cached.revision !== revision) {
        const result = await client.query('SELECT history FROM bench_issues WHERE id = $1', [id]);
        cached = result.rows[0].history;
        assert.equal(cached.summary, summary);
        assert.equal(cached.issueId, id);
      }
      assert.equal(cached.revision, round >= 2 && changes(id) ? 2 : 1);
    });
  }
}

async function upload(ids, execute) {
  for (const id of ids) {
    await execute(runnerFor(id), 'evidence', 'upload', (client) =>
      write(client, 'INSERT INTO bench_evidence VALUES ($1, $2)', [id, evidence])
    );
  }
}

export async function replay(count, execute) {
  const ids = Array.from({ length: count }, (_, id) => id);
  const run = (id) => execute.bind(null, runnerFor(id));
  const tasks = ids.map((id) => checkpointLoop(id, run(id)));
  for (const id of ids) tasks.push(refreshLoop(id, count, run(id)));
  for (const runner of [0, 1]) {
    const queue = ids.filter((id) => runnerFor(id) === runner).values();
    for (let i = 0; i < 4; i++) tasks.push(upload(queue, execute));
  }
  await settle(tasks);
}
async function settle(tasks) {
  const results = await Promise.allSettled(tasks);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

export async function verify(client, count) {
  const { rows } = await client.query(`
    SELECT i.id, i.owner, i.revision, e.body, array_agg(c.step ORDER BY c.step) AS checkpoints
    FROM bench_issues i JOIN bench_completions USING (id)
      JOIN bench_evidence e USING (id) JOIN bench_checkpoints c USING (id)
    GROUP BY i.id, e.id ORDER BY i.id`);
  assert.equal(rows.length, count);
  const expected = Array.from({ length: steps }, (_, i) => i + 1);
  for (const [id, row] of rows.entries()) {
    assert.equal(row.id, id);
    assert.equal(row.owner, runnerFor(id));
    assert.equal(row.revision, changes(id) ? 2 : 1);
    assert.deepEqual(row.checkpoints, id < 2 ? [...expected, 13] : expected);
    assert.deepEqual(row.body, evidence);
  }
  return {
    checkpoints: count * steps,
    resumedWrites: 2,
    completions: count,
    uploads: count,
    changes: rows.filter((row) => row.revision === 2).length,
  };
}
