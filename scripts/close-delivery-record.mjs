import { inspectCloseDeliveryRecord } from './factory-ui/close-delivery-record.mjs';

const [path] = process.argv.slice(2);
if (!path) throw Error('Usage: node scripts/close-delivery-record.mjs <merged-delivery.json>');
const record = inspectCloseDeliveryRecord(path);
console.log(JSON.stringify(record, null, 2));
if (record.gaps.length || record.attachments.some(({ status }) => status !== 'verified')) process.exitCode = 1;
