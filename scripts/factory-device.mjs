import { createInterface } from 'node:readline/promises';
import { pairDevice, serveDevice } from './factory-ui/device-client.mjs';

const [action, address, checkout] = process.argv.slice(2);
try {
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.origin !== address || !checkout || !['pair', 'run'].includes(action)) {
    throw Error('Use factory-device.mjs pair|run https://factory-host /local/project.');
  }
  if (action === 'run') await serveDevice(url.origin, checkout);
  else {
    const ui = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const fingerprint = await pairDevice(url.origin, checkout, ui);
      console.log(`Confirm ${fingerprint} in Factory, then run this command with run instead of pair.`);
    } finally {
      ui.close();
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
