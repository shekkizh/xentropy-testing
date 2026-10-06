import { test, expect } from '@playwright/test';

test('generic setup accepts original files, runs native tests, exports artifacts, and persists records', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Describe it. Attach it. Test it.' })).toBeVisible();
  await expect(page.locator('#runtime-state')).toHaveText('Connected to local runtime');
  await expect(page.getByRole('link', { name: /builder/i })).toHaveCount(0);
  await page.getByLabel('Name', { exact: true }).fill('Existing native client');
  await page.getByLabel('What should this workspace do?').fill('Run the supplied client with its native binary payload.');
  await page.locator('#context-files').setInputFiles([
    { name: 'behavior.md', mimeType: 'text/markdown', buffer: Buffer.from('# Native request\nPreserve CBOR bytes.') },
    { name: 'request.cbor', mimeType: 'application/cbor', buffer: Buffer.from([0xa1, 0x61, 0x78, 0x01]) },
    { name: 'client.mjs', mimeType: 'text/javascript', buffer: Buffer.from(`import http from 'node:http';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const bytes = readFileSync('request.cbor');
const server = http.createServer(async (req,res) => {
  assert.equal(req.method, 'PUT'); assert.equal(req.url, '/rpc?native=1');
  assert.equal(req.headers['content-type'], 'application/cbor');
  const chunks=[]; for await (const chunk of req) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
  res.writeHead(200, {'content-type':'application/cbor'}); res.end(bytes);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
 const result = await fetch('http://127.0.0.1:'+server.address().port+'/rpc?native=1', {method:'PUT', headers:{'content-type':'application/cbor'}, body:bytes});
 assert.equal(result.status,200); assert.deepEqual(Buffer.from(await result.arrayBuffer()),bytes);
 console.log('Native PUT and CBOR assertions passed');
} finally { await new Promise(resolve => server.close(resolve)); }`) },
  ]);
  await expect(page.locator('#file-count')).toContainText('3 files');
  await page.getByText('Use an existing launch command', { exact: true }).click();
  await page.getByLabel('Command, one argument per line').fill('node\nclient.mjs');
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(page.locator('#record-state')).toHaveText('draft');
  await page.getByRole('button', { name: 'Run workspace', exact: true }).click();
  await expect(page.locator('#record-state')).toHaveText('passed', { timeout: 15_000 });
  await expect(page.getByLabel('Workspace output')).toContainText('Native PUT and CBOR assertions passed');
  await page.getByRole('button', { name: 'Inspect / export files' }).click();
  await expect(page.locator('#generated-files')).toBeVisible();
  await page.locator('#generated-file-select').selectOption('request.cbor');
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download original file' }).click();
  const download = await downloading;
  const stream = await download.createReadStream();
  const chunks: Buffer[] = []; for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks)).toEqual(Buffer.from([0xa1, 0x61, 0x78, 0x01]));
  await page.reload();
  await expect(page.locator('#saved-workspaces')).toContainText('Existing native client');
  expect(errors).toEqual([]);
  await page.screenshot({ path: 'artifacts/platform-desktop.png', fullPage: true });
});

test('mobile dropzone preserves native files and has no horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/services');
  await expect(page.getByRole('heading', { name: 'Describe it. Attach it. Test it.' })).toBeVisible();
  await page.locator('#context-dropzone').evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from([0, 255, 128])], 'native.cbor', { type: 'application/cbor' }));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  });
  await expect(page.locator('#context-list')).toContainText('native.cbor');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/platform-mobile.png', fullPage: true });
});
