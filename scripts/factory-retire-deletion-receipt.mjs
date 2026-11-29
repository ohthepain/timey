import { retireDeletionCleanupReceipt } from './factory-ui/stores/deletion-receipts.mjs';
import { openProjectStores } from './factory-ui/stores/runtime.mjs';

const [apply, operationId, receiptId, ...extra] = process.argv.slice(2);
if (apply !== '--apply' || !operationId || !receiptId || extra.length)
  throw Error('Usage: node scripts/factory-retire-deletion-receipt.mjs --apply DELETION_ID CLEANUP_RECEIPT_ID');

const storage = await openProjectStores(process.cwd(), { allowPending: true });
try {
  console.log(JSON.stringify(await retireDeletionCleanupReceipt(storage.stores, { operationId, receiptId })));
} finally {
  await storage.close();
}
