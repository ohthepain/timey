// Standard short-context USD per million tokens, input / cached input / output.
// https://developers.openai.com/api/docs/pricing (2026-12-15)
const rates = new Map([
  ['gpt-6.3-astra', [8, 0.4, 40]],
  ['gpt-6.2-astra', [8, 0.4, 40]],
  ['gpt-6.2-sol', [2, 0.1, 10]],
  ['gpt-6.1-sol', [2, 0.1, 10]],
  ['gpt-6.1-terra', [1, 0.05, 5]],
  ['gpt-6-luna', [0.1, 0.01, 0.5]],
]);

function completeUsage({ inputTokens, cachedInputTokens, outputTokens } = {}) {
  return [inputTokens, cachedInputTokens, outputTokens].every(Number.isFinite) && cachedInputTokens <= inputTokens;
}

function estimateApiUsd(model, usage) {
  const rate = rates.get(model);
  if (!rate || !completeUsage(usage)) return null;
  const { inputTokens, cachedInputTokens, outputTokens } = usage;
  const [input, cached, output] = rate;
  return ((inputTokens - cachedInputTokens) * input + cachedInputTokens * cached + outputTokens * output) / 1e6;
}

export function turnPricing(billing, model, usage) {
  const equivalentUsd = estimateApiUsd(model, usage);
  return {
    equivalentUsd,
    estimatedUsd: billing === 'apiKey' ? equivalentUsd : null,
    rateVersion: equivalentUsd === null ? null : '2026-12-15-standard-short',
  };
}

const counters = {
  turns: '1',
  reported: "details->>'$.usage.inputTokens' IS NOT NULL AND details->>'$.usage.outputTokens' IS NOT NULL",
  apiTurns: "coalesce(details->>'billing' = 'apiKey',0)",
  unknownTurns: "coalesce(details->>'billing','unknown') NOT IN ('apiKey','chatgpt')",
  priced: "details->>'estimatedUsd' IS NOT NULL",
  estimatedUsd: "coalesce(details->>'estimatedUsd',0)",
  comparable: "details->>'equivalentUsd' IS NOT NULL",
  equivalentUsd: "coalesce(details->>'equivalentUsd',0)",
};
for (const field of ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens'])
  counters[field] = "details->>'$.usage." + field + "'";
const fields = Object.keys(counters);
const totals = fields.map((key) => `sum(${key}) AS ${key}`).join(',');
const additions = fields.map((key) => `${key}=coalesce(${key}+excluded.${key},${key},excluded.${key})`).join(',');

function accumulate(source) {
  return `INSERT INTO codex_usage
    SELECT coalesce(details->>'project',''), coalesce(details->>'issueId',''), coalesce(details->>'nightRunId',''),
      details->>'startedAt', ${Object.values(counters).join(',')}
    FROM (${source}) WHERE true
    ON CONFLICT(project,issueId,nightRunId) DO UPDATE SET latest=max(latest,excluded.latest),${additions};`;
}

// Migrate earlier issue totals once. Their ChatGPT prices and run IDs are unknown.
export const issueUsageSchema = `
  BEGIN IMMEDIATE;
  CREATE TABLE IF NOT EXISTS codex_usage (
    project TEXT, issueId TEXT, nightRunId TEXT, latest INTEGER,
    ${fields.map((key) => key + (key.endsWith('Usd') ? ' REAL' : ' INTEGER')).join(',')},
    PRIMARY KEY(project,issueId,nightRunId)
  );
  CREATE TABLE IF NOT EXISTS codex_issue_usage (
    project TEXT, issueId TEXT, latest INTEGER, turns INTEGER, reported INTEGER,
    inputTokens INTEGER, cachedInputTokens INTEGER, outputTokens INTEGER, reasoningOutputTokens INTEGER,
    apiTurns INTEGER, priced INTEGER, estimatedUsd REAL, PRIMARY KEY(project,issueId)
  );
  INSERT OR IGNORE INTO codex_usage SELECT project,issueId,'',latest,turns,reported,apiTurns,turns-apiTurns,
    priced,estimatedUsd,priced,estimatedUsd,inputTokens,cachedInputTokens,outputTokens,reasoningOutputTokens FROM codex_issue_usage;
  ${accumulate("SELECT details FROM diagnostic_activity WHERE category='codex' AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE name IN ('count_issue_usage','count_codex_usage'))")}
  DROP TRIGGER IF EXISTS count_issue_usage;
  DELETE FROM codex_issue_usage;
  CREATE TRIGGER IF NOT EXISTS count_codex_usage AFTER INSERT ON diagnostic_activity WHEN NEW.category='codex' BEGIN
    ${accumulate('SELECT NEW.details AS details')}
  END;
  COMMIT;
`;

export function usageGroups(db, group) {
  const keys = { projects: 'project', runs: 'project,nightRunId', issues: 'project,issueId' };
  const columns = Object.hasOwn(keys, group) ? keys[group] : keys.issues;
  return db
    .prepare(`SELECT ${columns}, max(latest) AS latest, ${totals} FROM codex_usage
    GROUP BY ${columns} ORDER BY latest DESC LIMIT 500`)
    .all();
}
