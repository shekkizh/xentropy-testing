import { test, expect } from '@playwright/test';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('local setup references original files, runs native tests in place, and exports paths only', async ({ page }) => {
  const source = await realpath(await mkdtemp(join(tmpdir(), 'xentropy-browser-original-')));
  try {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Describe it. Attach it. Test it.' })).toBeVisible();
  await expect(page.locator('#runtime-state')).toHaveText('Connected to local runtime');
  await expect(page.getByRole('link', { name: /builder/i })).toHaveCount(0);
  await page.getByLabel('Name', { exact: true }).fill('Existing native client');
  await page.getByLabel('What should this workspace do?').fill('Run the supplied client with its native binary payload.');
  await expect(page.locator('#remote-intake')).toBeHidden();
  await page.getByLabel('Working directory', {exact:true}).fill(source);
  await writeFile(join(source, 'request.cbor'), Buffer.from([0xa1,0x61,0x78,0x01]));
  await writeFile(join(source, 'client.mjs'), `import http from 'node:http';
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
} finally { await new Promise(resolve => server.close(resolve)); }`);
  await page.getByText('Use an existing launch command', { exact: true }).click();
  await page.getByLabel('Command, one argument per line').fill('node\nclient.mjs');
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(page.locator('#record-state')).toHaveText('draft');
  await writeFile(join(source, 'request.cbor'), Buffer.from([0,255,128]));
  await page.getByRole('button', { name: 'Run workspace', exact: true }).click();
  await expect(page.locator('#record-state')).toHaveText('passed', { timeout: 15_000 });
  await expect(page.getByLabel('Workspace output')).toContainText('Native PUT and CBOR assertions passed');
  await page.getByRole('button', { name: 'Inspect workspace' }).click();
  await expect(page.locator('#generated-files')).toBeVisible();
  await expect(page.locator('#file-preview')).toContainText(source);
  await expect(page.locator('#download-file')).toBeHidden();
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export workspace' }).click();
  const download = await downloading;
  const stream = await download.createReadStream();
  const chunks: Buffer[] = []; for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  const exported = JSON.parse(Buffer.concat(chunks).toString());
  expect(exported.directory).toBe(source); expect(exported.files).toBeUndefined();
  await page.reload();
  await expect(page.locator('#saved-workspaces')).toContainText('Existing native client');
  expect(errors).toEqual([]);
  await page.screenshot({ path: 'artifacts/platform-desktop.png', fullPage: true });
  } finally { await rm(source, {recursive:true, force:true}); }
});

test('mobile local path drop never uploads bytes and explains hidden browser paths', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/services');
  await expect(page.locator('#local-intake')).toBeVisible();
  await page.locator('#local-paths').evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from([0, 255, 128])], 'native.cbor', { type: 'application/cbor' }));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  });
  await expect(page.getByRole('status')).toContainText('no file bytes were read');
  await page.locator('#local-paths').evaluate(element => {
    const data = new DataTransfer(); data.setData('text/uri-list', 'file:///original/spec.pdf');
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  });
  await expect(page.locator('#local-paths')).toHaveValue('/original/spec.pdf');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'artifacts/platform-mobile.png', fullPage: true });
});

test('remote connection accepts native file drops and uploads bytes without local path metadata', async ({ page }) => {
  let body: any;
  await page.route('https://runtime.example/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let result: unknown = [];
    if (path === '/v1/capabilities') result = {serviceWorkspaces:{available:true,prepareAvailable:false,seconds:240},models:[]};
    if (path === '/v1/subscription') result = {plan:{id:'free',monthlyPriceUsd:0},credits:{unit:'micro-USD',includedMicroUsd:5000000,usedMicroUsd:0,remainingMicroUsd:5000000,resetsAt:'2026-11-01T00:00:00Z',rollover:false}};
    if (route.request().method() === 'POST') {
      body = route.request().postDataJSON();
      result = {id:'remote-1',name:body.name,instructions:body.instructions,command:['sh','run.sh'],state:'draft',output:''};
    }
    await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(result)});
  });
  await page.goto('/');
  await page.getByLabel('Working directory', {exact:true}).fill('/local/path-never-uploaded');
  await page.getByText('Connect hosted runtime', {exact:true}).click();
  await page.getByLabel('Runtime origin', {exact:true}).fill('https://runtime.example');
  await page.getByLabel('Service credential', {exact:true}).fill('xent_s_browser-test');
  await page.getByRole('button', {name:'Connect',exact:true}).click();
  await expect(page.locator('#remote-intake')).toBeVisible();
  await expect(page.locator('#local-intake')).toBeHidden();
  await page.getByLabel('Name', {exact:true}).fill('Original bytes');
  await page.getByLabel('What should this workspace do?').fill('Use the attached binary format.');
  await page.locator('#context-dropzone').evaluate(element => {
    const data = new DataTransfer(); data.items.add(new File([Uint8Array.from([0,255,128])], 'slides.key'));
    element.dispatchEvent(new DragEvent('drop', {bubbles:true,cancelable:true,dataTransfer:data}));
  });
  await expect(page.locator('#context-list')).toContainText('slides.key');
  await page.getByRole('button', {name:'Create workspace',exact:true}).click();
  await expect(page.locator('#record-state')).toHaveText('draft');
  expect(body.directory).toBeUndefined(); expect(body.paths).toBeUndefined();
  expect(body.files[0]).toMatchObject({path:'slides.key',encoding:'base64',content:'AP+A'});
});
