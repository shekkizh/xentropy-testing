import { test, expect } from '@playwright/test';

for (const viewport of [{name: 'desktop', width: 1440, height: 1000}, {name: 'mobile', width: 390, height: 844}]) {
  test(`${viewport.name} hosted credits retain small operation prices and refresh after exhaustion`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const token = 'xent_s_browser-credit-test';
    let usedMicroUsd = 0, balanceReads = 0, posts = 0;
    const record = {id: 'credit-workspace', name: 'Native client trial', instructions: 'Run the existing native client.', command: ['sh', 'run.sh'], state: 'draft', output: ''};
    await page.route('https://credit-runtime.example/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      expect(request.headers().authorization).toBe(`Bearer ${token}`);
      let result: unknown, status = 200;
      if (path === '/v1/capabilities') result = {
        models: ['priced-model'], serviceWorkspaces: {available: true, prepareAvailable: true, seconds: 240},
        pricing: {kind: 'fixed-workspace-operation-credit', unit: 'micro-USD',
          prepareRates: [{model: 'priced-model', amountMicroUsd: 1, rateVersion: 'a'.repeat(64)}],
          runRate: {amountMicroUsd: 1234, rateVersion: 'a'.repeat(64)}},
      };
      else if (path === '/v1/subscription') {
        balanceReads++;
        result = {status: 'active', plan: {id: 'free', name: 'Free subscription', monthlyPriceUsd: 0, monthlyCreditMicroUsd: 5000000},
          credits: {unit: 'micro-USD', includedMicroUsd: 5000000, usedMicroUsd, remainingMicroUsd: 5000000 - usedMicroUsd, resetsAt: '2026-11-01T00:00:00Z', rollover: false}};
      } else if (path === '/v1/workspaces') result = [record];
      else if (path.endsWith('/prepare')) {
        posts++; usedMicroUsd = 1; record.state = 'ready';
        result = {callId: 'prepare-credit-call', replayed: false, record, charge: {amountMicroUsd: 1, rateVersion: 'a'.repeat(64), period: '2026-10'}};
      } else if (path.endsWith('/run')) {
        posts++; usedMicroUsd = 5000000; status = 402;
        result = {code: 'credits_exhausted', error: 'Monthly credits are exhausted.'};
      } else if (path === '/v1/workspaces/credit-workspace') result = record;
      else throw new Error(`Unexpected hosted request: ${path}`);
      await route.fulfill({status, contentType: 'application/json', body: JSON.stringify(result)});
    });
    await page.goto('/services');
    await expect(page.locator('#runtime-state')).toHaveText('Connected to local runtime');
    await page.getByText('Connect hosted runtime', {exact: true}).click();
    await page.getByLabel('Runtime origin', {exact: true}).fill('https://credit-runtime.example');
    await page.getByLabel('Service credential', {exact: true}).fill(token);
    await page.getByRole('button', {name: 'Connect', exact: true}).click();
    await expect(page.locator('#hosted-plan')).toHaveText('Free subscription · $0/month');
    await expect(page.locator('#hosted-monthly-credits')).toHaveText('$5.00');
    await expect(page.locator('#hosted-remaining-credits')).toHaveText('$5.00');
    await expect(page.locator('#hosted-credit-reset')).toHaveText('2026-11-01 UTC');
    await expect(page.locator('#operation-credit-help')).toContainText('Prepare (priced-model): $0.000001 credits');
    await expect(page.locator('#operation-credit-help')).toContainText('Run: $0.001234 credits');
    await page.getByRole('button', {name: 'Prepare with Codex', exact: true}).click();
    await expect(page.locator('#hosted-remaining-credits')).toHaveText('$4.999999');
    await expect(page.locator('#record-state')).toHaveText('ready');
    await page.getByRole('button', {name: 'Run workspace', exact: true}).click();
    await expect(page.locator('#message')).toContainText('Monthly credits are exhausted.');
    await expect(page.locator('#hosted-remaining-credits')).toHaveText('$0.00');
    await expect(page.locator('#record-state')).toHaveText('ready');
    await expect(page.locator('#recover-request')).toBeHidden();
    expect(posts).toBe(2); expect(balanceReads).toBe(5);
    await expect(page.locator('#hosted-credential')).toHaveValue('');
    expect(await page.evaluate(() => JSON.stringify({...localStorage}))).not.toContain(token);
    expect(await page.locator('body').innerText()).not.toContain(token);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.screenshot({path: `output/playwright/hosted-credit-${viewport.name}.png`, fullPage: true});
  });
}
