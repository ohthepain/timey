import { watch } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

// Recursive watch setup traverses the checkout synchronously on Linux.
watch(workerData, { recursive: true }, (_event, file) => parentPort.postMessage(file));
parentPort.postMessage(null);
