import { rmdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { inspectCheckout, removeCheckout, withCleanupLock } from './cleanup-safety.mjs';

function removeEmptyParent(checkout) {
  try {
    rmdirSync(dirname(checkout));
  } catch (error) {
    console.warn('Preserved temporary directory. %s', error.message);
  }
}

function requireOriginal(initial, current, head) {
  if (!initial.identity || current.identity !== initial.identity || initial.head !== head)
    throw new Error('Checkout identity or revision changed.');
}

export function temporaryCleanup(root, checkout, head, { emptyParent = false } = {}) {
  const initial = inspectCheckout(root, checkout, null);
  return (restore) => {
    try {
      withCleanupLock(root, () => {
        const current = inspectCheckout(root, checkout, null);
        requireOriginal(initial, current, head);
        restore?.(current);
        const reviewed = restore ? inspectCheckout(root, checkout, null) : current;
        requireOriginal(reviewed, initial, head);
        removeCheckout(root, checkout, reviewed);
      });
    } catch (error) {
      console.warn('Preserved temporary checkout %s for review. %s', checkout, error.message.slice(0, 240));
      return false;
    }
    if (emptyParent) removeEmptyParent(checkout);
    return true;
  };
}
