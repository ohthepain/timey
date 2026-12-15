import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { retainCloseDeliveryRecord } from './factory-ui/close-delivery-record.mjs';
import { openArtifactStore } from './factory-ui/stores/artifacts.mjs';
import { hydrateEvidence, registerEvidenceResolver } from './factory-ui/stores/evidence.mjs';

const root = process.cwd();
const { manifest, deliveryRecord } = JSON.parse(readFileSync(0));
const artifacts = await openArtifactStore({ id: 'proof', kind: 'files' }, { root, projectId: 'factory' });
const hydrated = await hydrateEvidence({ manifest, artifacts, directory: join(root, '.issues/hydrated') });
assert.deepEqual(hydrated.gaps, []);
registerEvidenceResolver(root, hydrated);
const archive = join(root, '.issues/archive');
mkdirSync(archive);
const files = retainCloseDeliveryRecord(root, archive, { deliveryRecord });
process.stdout.write(files.at(-1).path);
