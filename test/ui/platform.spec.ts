import { test, expect } from '@playwright/test';
import { emptyActivityResponse, capabilities, configurePlatform, connectOperator, operatorToken, platformOrigin, rateVersion, subscription } from './fixtures.js';

test('a missing platform endpoint leaves an editable draft and never attempts local execution', async ({ page }) => {
  await configurePlatform(page, '');
  const apiRequests: string[] = [], errors: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) apiRequests.push(request.url()); });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/services');
  await expect(page.locator('#runtime-state')).toContainText(/unavailable/i);
  await page.getByLabel('Name', { exact: true }).fill('A browser draft');
  await page.getByLabel('What should this workspace do?').fill('Build an API from the attached examples.');
  await page.locator('#context-files').setInputFiles({ name: 'request.cbor', mimeType: 'application/cbor', buffer: Buffer.from([0, 255, 128]) });
  await expect(page.locator('#context-list')).toContainText('request.cbor');
  await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeDisabled();
  await expect(page.locator('#hosted-origin, #local-intake, #local-directory, #local-paths, #export-draft, #import-draft, #draft-file, #export-workspace')).toHaveCount(0);
  await expect(page.locator('body')).not.toHaveAttribute('data-runtime', 'local');
  await page.reload();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('A browser draft');
  await expect(page.locator('#context-list')).toContainText('request.cbor');
  expect(apiRequests).toEqual([]); expect(errors).toEqual([]);
});

for (const viewport of [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'mobile', width: 390, height: 844 }]) {
  test(`${viewport.name} platform uploads native bytes, runs, and inspects generated files`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await configurePlatform(page);
    const errors: string[] = [], requests: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    let body: any, runKey: string | undefined, usedMicroUsd = 0;
    let record: any;
    const files = [{ path: 'request.cbor', encoding: 'base64', content: 'AP+A' }, { path: 'run.sh', encoding: 'utf8', content: '#!/bin/sh\necho Native assertions passed\n', executable: true }];
    await page.route(`${platformOrigin}/**`, async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      requests.push(path);
      expect(request.headers().authorization).toBe(`Bearer ${operatorToken}`);
      let result: unknown;
      if (path === '/v1/capabilities') result = capabilities;
      else if (path === '/v1/subscription') result = subscription(usedMicroUsd);
      else if (path === '/v1/workspaces' && request.method() === 'GET') result = record ? [record] : [];
      else if (path === '/v1/workspaces' && request.method() === 'POST') {
        body = request.postDataJSON(); record = { id: 'native-workspace', name: body.name, instructions: body.instructions, command: body.command, state: 'draft', output: '' }; result = record;
      } else if (path === '/v1/workspaces/native-workspace/run') {
        runKey = request.headers()['idempotency-key']; usedMicroUsd = 1234;
        expect(request.postDataJSON()).toEqual({ creditRateVersion: rateVersion });
        record = { ...record, state: 'passed', output: 'Native assertions passed' };
        result = { callId: 'native-run', record, charge: { amountMicroUsd: 1234, rateVersion, period: '2026-10' }, hosting: { cleanup: 'stopped' } };
      } else if (path === '/v1/workspaces/native-workspace/files') result = { files };
      else if (path === '/v1/workspaces/native-workspace') result = record;
      else if (path === '/v1/runs' || path === '/v1/analytics') result = emptyActivityResponse(route.request().url());
      else throw new Error(`Unexpected platform request: ${path}`);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
    });
    await page.goto('/services');
    await connectOperator(page);
    await page.getByLabel('Name', { exact: true }).fill('Original bytes');
    await page.getByLabel('What should this workspace do?').fill('Use the attached binary format.');
    await page.locator('#context-dropzone').evaluate(element => {
      const data = new DataTransfer(); data.items.add(new File([Uint8Array.from([0, 255, 128])], 'request.cbor', { type: 'application/cbor' }));
      element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
    });
    await expect(page.locator('#context-list')).toContainText('request.cbor');
    await page.getByText('Use an existing launch command', { exact: true }).click();
    await page.getByLabel('Command, one argument per line').fill('sh\nrun.sh');
    await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
    await expect(page.locator('#record-state')).toHaveText('draft');
    expect(body.directory).toBeUndefined(); expect(body.paths).toBeUndefined();
    expect(body.files[0]).toMatchObject({ path: 'request.cbor', encoding: 'base64', content: 'AP+A' });
    await page.getByRole('button', { name: 'Run workspace', exact: true }).click();
    await expect(page.locator('#record-state')).toHaveText('passed');
    await expect(page.getByLabel('Workspace output')).toContainText('Native assertions passed');
    await expect(page.locator('#hosted-remaining-credits')).toHaveText('$4.998766');
    expect(runKey).toBeTruthy();
    await page.getByRole('button', { name: 'Inspect workspace' }).click();
    await expect(page.locator('#generated-files')).toBeVisible();
    await expect(page.locator('#generated-file-select')).toContainText('request.cbor');
    await page.locator('#generated-file-select').selectOption('run.sh');
    await expect(page.locator('#file-preview')).toContainText('Native assertions passed');
    await page.locator('#generated-file-select').selectOption('request.cbor');
    const downloading = page.waitForEvent('download');
    await page.locator('#download-file').click();
    const stream = await (await downloading).createReadStream();
    const chunks: Buffer[] = []; for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([0, 255, 128]));
    expect(requests.some(path => path.endsWith('/export') || path.startsWith('/api/'))).toBe(false);
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(operatorToken);
    expect(await page.locator('body').innerText()).not.toContain(operatorToken);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.screenshot({ path: `output/playwright/platform-${viewport.name}.png`, fullPage: true });
  });
}

test('an uncertain run recovers using the same admission key without another charge', async ({ page }) => {
  await configurePlatform(page);
  const record = { id: 'recovery-workspace', name: 'Recover a native client run', instructions: 'Keep its original result.', command: ['sh', 'run.sh'], state: 'ready', output: '' };
  const requests: { key: string | undefined; body: unknown }[] = [];
  let usedMicroUsd = 0;
  await page.route(`${platformOrigin}/**`, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    let result: unknown;
    if (path === '/v1/capabilities') result = capabilities;
    else if (path === '/v1/subscription') result = subscription(usedMicroUsd);
    else if (path === '/v1/workspaces') result = [record];
    else if (path === '/v1/workspaces/recovery-workspace') result = record;
    else if (path.endsWith('/run')) {
      requests.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() });
      usedMicroUsd = 1234;
      if (requests.length === 1) { await route.abort('failed'); return; }
      record.state = 'passed'; record.output = 'Recovered original result';
      result = { callId: 'original-run', replayed: true, record, charge: { amountMicroUsd: 1234, rateVersion, period: '2026-10' } };
    } else if (path === '/v1/runs' || path === '/v1/analytics') result = emptyActivityResponse(route.request().url());
    else throw new Error(`Unexpected platform request: ${path}`);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
  });
  await page.goto('/services'); await connectOperator(page);
  await page.getByRole('button', { name: 'Run workspace', exact: true }).click();
  await expect(page.locator('#recover-request')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run workspace', exact: true })).toBeDisabled();
  await page.locator('#recover-request').click();
  await expect(page.locator('#record-state')).toHaveText('passed');
  await expect(page.locator('#record-output')).toHaveText('Recovered original result');
  await expect(page.locator('#record-hosting')).toContainText('Replayed result');
  await expect(page.locator('#hosted-remaining-credits')).toHaveText('$4.998766');
  await expect(page.locator('#recover-request')).toBeHidden();
  expect(requests).toHaveLength(2); expect(requests[0].key).toBeTruthy(); expect(requests[1]).toEqual(requests[0]);
});

for (const example of ['astronomy-checkout', 'order-fulfillment']) {
  test(`${example} opens as a reviewable draft and preserves later edits across reloads`, async ({ page }) => {
    await configurePlatform(page, '');
    const requests: string[] = [], mutations: string[] = [];
    page.on('request', request => {
      requests.push(new URL(request.url()).pathname);
      if (!['GET', 'HEAD'].includes(request.method())) mutations.push(request.url());
    });
    await page.goto(`/services?example=${example}`);
    await expect(page.getByLabel('Name', { exact: true })).not.toHaveValue('');
    await expect(page.locator('#context-list')).toContainText('run.sh');
    await expect(page.getByLabel('Command, one argument per line')).toHaveValue(/run\.sh/);
    await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeDisabled();
    expect(requests).toContain(`/resources/demos/${example}.workspace.json`);
    expect(new URL(page.url()).searchParams.has('example')).toBe(false);
    await page.getByLabel('Name', { exact: true }).fill(`My edited ${example}`);
    await page.getByLabel('What should this workspace do?').fill('Keep my changes to this example.');
    await page.getByRole('button', { name: 'Remove run.sh', exact: true }).click();
    await page.reload();
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue(`My edited ${example}`);
    await expect(page.getByLabel('What should this workspace do?')).toHaveValue('Keep my changes to this example.');
    await expect(page.getByRole('button', { name: 'Remove run.sh', exact: true })).toHaveCount(0);
    expect(requests.filter(path => path === `/resources/demos/${example}.workspace.json`)).toHaveLength(1);
    expect(mutations).toEqual([]);
  });
}

test('unknown example values never become a fetch path', async ({ page }) => {
  await configurePlatform(page, '');
  const requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  await page.goto('/services?example=..%2Fprivate');
  await expect(page.locator('#message')).toContainText(/unknown|unavailable|not available/i);
  expect(requests.some(url => new URL(url).pathname.startsWith('/resources/demos/'))).toBe(false);
  await expect(page.locator('#context-list li')).toHaveCount(0);
});
