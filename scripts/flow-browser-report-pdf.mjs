import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

export async function verifyReportDownload({ page, output, filename, includes, excludes, screenshot }) {
  const button = page.locator('.report-toolbar').getByRole('button', { name: 'Download report as PDF' });
  assert.equal(await button.evaluate((node) => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
  if (screenshot) await screenshot('investigation-report-pdf');
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  assert.equal(download.suggestedFilename(), filename);
  const path = join(output, filename);
  await download.saveAs(path);
  const body = await readPdf(path);
  writeFileSync(path + '.txt', body + '\n');
  const normalized = body.replace(/\s+/g, ' ');
  for (const phrase of includes) assert.ok(normalized.includes(phrase), 'Downloaded report contains ' + phrase);
  for (const phrase of excludes) assert.ok(!normalized.includes(phrase), 'Downloaded report excludes ' + phrase);
}

async function readPdf(path) {
  const report = await getDocument({ data: new Uint8Array(readFileSync(path)) }).promise;
  try {
    const text = [];
    for (let index = 1; index <= report.numPages; index++) {
      const sheet = await report.getPage(index);
      const content = await sheet.getTextContent();
      text.push(content.items.map((row) => row.str).join(' '));
    }
    return text.join('\n\n');
  } finally {
    await report.destroy();
  }
}
