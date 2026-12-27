import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { setTimeout as delay } from 'node:timers/promises';
import { assertStore, hash, storeError, verifyReceipt, retireReceipt } from './records.mjs';
import { readProjectEnv } from '../../project-env.mjs';

function transactionChange(expected, writes, key, table) {
  const condition =
    expected.revision === null
      ? { ConditionExpression: 'attribute_not_exists(PK)' }
      : {
          ConditionExpression: '#revision = :revision',
          ExpressionAttributeNames: { '#revision': 'revision' },
          ExpressionAttributeValues: { ':revision': expected.revision },
        };
  const common = { TableName: table, ...condition };
  const itemKey = key('R#' + expected.key);
  if (!writes.has(expected.key)) return { ConditionCheck: { ...common, Key: itemKey } };
  const value = writes.get(expected.key);
  return value ? { Put: { ...common, Item: { ...itemKey, ...value } } } : { Delete: { ...common, Key: itemKey } };
}

const row = (item) => (item ? { key: item.key, revision: item.revision, value: item.value } : null);
function unavailable() {
  return storeError('STORE_UNAVAILABLE', 'The configured DynamoDB store is unavailable.');
}
async function batchPage(document, table, Keys, records, retry = 0) {
  const RequestItems = { [table]: { Keys, ConsistentRead: true } };
  const { Responses = {}, UnprocessedKeys = {} } = await document
    .send(new BatchGetCommand({ RequestItems }))
    .catch(() => {
      throw unavailable();
    });
  const { [table]: items = [] } = Responses;
  for (const item of items) records.set(item.key, row(item));
  const { [table]: { Keys: remaining = [] } = {} } = UnprocessedKeys;
  if (!remaining.length) return;
  if (retry === 4) throw unavailable();
  await delay(20 * (retry + 1));
  await batchPage(document, table, remaining, records, retry + 1);
}
async function activityBatch(document, table, keys, itemKey) {
  const records = new Map();
  const unique = [...new Set(keys)].map(itemKey);
  for (let start = 0; start < unique.length; start += 100)
    await batchPage(document, table, unique.slice(start, start + 100), records);
  return keys.map((value) => records.get(value) ?? null);
}

export async function openDynamoRecords(config, { projectId, root }) {
  assertStore(typeof config.table === 'string' && /^[\w.-]{3,255}$/.test(config.table), 'Configure a DynamoDB table.');
  const env = { ...readProjectEnv(root), ...process.env };
  const client = new DynamoDBClient({
    region: config.region || env[config.regionEnv || 'AWS_REGION'],
    ...(config.endpoint && { endpoint: config.endpoint }),
  });
  const document = DynamoDBDocumentClient.from(client);
  const partition = `P#${hash(projectId)}#S#${hash(config.id)}`;
  const key = (sk) => ({ PK: partition, SK: sk });
  const recordKey = (value) => 'R#' + value;
  const operationKey = (value) => 'O#' + hash(value);
  const getItem = async (sk) =>
    (await document.send(new GetCommand({ TableName: config.table, Key: key(sk), ConsistentRead: true }))).Item;
  const receiptFor = async (request) => {
    const prior = await getItem(operationKey(request.operationId));
    return prior ? verifyReceipt(prior.receipt, request.inputDigest) : null;
  };
  async function recoverTransaction(request, error, attempt) {
    const landed = await receiptFor(request);
    if (landed) return landed;
    const reasons = error.CancellationReasons || [];
    if (reasons.some((reason) => reason.Code === 'ConditionalCheckFailed'))
      throw storeError('STORE_CONFLICT', 'The stored revision changed. Refresh before editing.');
    if (!['TransactionCanceledException', 'TransactionConflictException'].includes(error.name)) throw error;
    if (attempt === 4) throw unavailable();
    await delay(20 * (attempt + 1));
    return null;
  }
  async function query(prefix, visit) {
    let cursor;
    do {
      const page = await document
        .send(
          new QueryCommand({
            TableName: config.table,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: { ':pk': partition, ':prefix': prefix },
            ConsistentRead: true,
            ExclusiveStartKey: cursor,
          })
        )
        .catch(() => {
          throw unavailable();
        });
      for (const item of page.Items ?? []) await visit(item);
      cursor = page.LastEvaluatedKey;
    } while (cursor);
  }
  const receiptEntry = (item) => ({ id: item.SK.slice(2), receipt: item.receipt });
  const retainedOperationKey = (id) => {
    assertStore(/^[a-f0-9]{64}$/.test(id), 'Choose a retained DynamoDB operation identity.');
    return 'O#' + id;
  };
  async function writeOperation(request, changesFor) {
    try {
      const prior = await receiptFor(request);
      if (prior) return prior;
      const TransactItems = await changesFor();
      TransactItems.push({
        Put: {
          TableName: config.table,
          Item: { ...key(operationKey(request.operationId)), receipt: request.receipt },
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      });
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await document.send(new TransactWriteCommand({ TransactItems }));
          return request.receipt;
        } catch (error) {
          const landed = await recoverTransaction(request, error, attempt);
          if (landed) return landed;
        }
      }
    } catch (error) {
      if (error.code?.startsWith('STORE_')) throw error;
      throw unavailable();
    }
  }
  return {
    async receipt(operationId) {
      try {
        return (await getItem(operationKey(operationId)))?.receipt ?? null;
      } catch {
        throw unavailable();
      }
    },
    async retainedPayloads({ visitRecord, visitReceipt } = {}) {
      const records = [];
      const receipts = [];
      const recordVisitor = visitRecord ?? ((record) => records.push(record));
      const receiptVisitor = visitReceipt ?? ((receipt) => receipts.push(receipt));
      await query('R#', (item) => recordVisitor(row(item)));
      await query('O#', (item) => receiptVisitor(receiptEntry(item)));
      return { records, receipts };
    },
    retireReceipts(request) {
      return writeOperation(request, () =>
        Promise.all(
          request.receipts.map(async (item) => {
            const target = retainedOperationKey(item.id);
            assertStore(target !== operationKey(request.operationId), 'A deletion operation cannot retire itself.');
            const old = (await getItem(target))?.receipt;
            const receipt = retireReceipt(old, item, request);
            return {
              Put: {
                TableName: config.table,
                Item: { ...key(target), receipt },
                ConditionExpression: '#receipt = :receipt',
                ExpressionAttributeNames: { '#receipt': 'receipt' },
                ExpressionAttributeValues: { ':receipt': old },
              },
            };
          })
        )
      );
    },
    activityBatch: (keys) => activityBatch(document, config.table, keys, (value) => key(recordKey(value))),
    async get(value) {
      try {
        return row(await getItem(recordKey(value)));
      } catch {
        throw unavailable();
      }
    },
    async list(prefix) {
      const records = [];
      await query(recordKey(prefix), (item) => records.push(row(item)));
      return records;
    },
    async visit(prefix, visit) {
      await query(recordKey(prefix), (item) => visit(row(item)));
    },
    commit(request) {
      return writeOperation(request, () => {
        const writes = new Map(request.writes.map((write) => [write.key, write.record]));
        return request.expected.map((expected) => transactionChange(expected, writes, key, config.table));
      });
    },
    close() {
      client.destroy();
    },
  };
}
