import { AsyncLocalStorage } from 'node:async_hooks';

export const deletionContext = new AsyncLocalStorage();
