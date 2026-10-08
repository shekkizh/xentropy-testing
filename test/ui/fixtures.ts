import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';

export const platformOrigin = 'https://platform.example.test';
export const operatorToken = 'xent_s_browser-test';
export const rateVersion = 'a'.repeat(64);
export const capabilities = {
  models: ['priced-model'], serviceWorkspaces: { available: true, prepareAvailable: true, seconds: 240 },
  pricing: { kind: 'fixed-workspace-operation-credit', unit: 'micro-USD',
    prepareRates: [{ model: 'priced-model', amountMicroUsd: 1, rateVersion }], runRate: { amountMicroUsd: 1234, rateVersion } },
};
export function subscription(usedMicroUsd = 0) {
  return { status: 'active', plan: { id: 'free', name: 'Free subscription', monthlyPriceUsd: 0, monthlyCreditMicroUsd: 5000000 },
    credits: { unit: 'micro-USD', includedMicroUsd: 5000000, usedMicroUsd, remainingMicroUsd: 5000000 - usedMicroUsd, resetsAt: '2026-11-01T00:00:00Z', rollover: false } };
}

export function emptyActivityResponse(requestUrl: string) {
  const url = new URL(requestUrl);
  if (url.pathname === '/v1/runs') return {records: [], nextCursor: null};
  if (url.pathname !== '/v1/analytics') return undefined;
  const days = url.searchParams.get('days') === 'all' ? null : 30;
  return {days, from: days === null ? null : '2026-09-08T00:00:00.000Z',
    totals: {operations: 0, runs: 0, preparations: 0, passed: 0, failed: 0, cancelled: 0, running: 0, indeterminate: 0, unknown: 0, passRate: null, averageDurationMs: null, creditsMicroUsd: 0, unpricedOperations: 0},
    workspaces: [], daily: []};
}

// Configure the real shipped page exactly at its public meta boundary. All script,
// markup, file handling, and account/credit state transitions run in the browser.
export async function configurePlatform(page: Page, origin = platformOrigin, clerkKey = '') {
  const html = readFileSync(new URL('../../web/services.html', import.meta.url), 'utf8')
    .replace('<meta name="xentropy-service-origin" content="">', `<meta name="xentropy-service-origin" content="${origin}">`)
    .replace('<meta name="xentropy-clerk-publishable-key" content="">', `<meta name="xentropy-clerk-publishable-key" content="${clerkKey}">`);
  await page.route(/\/services\/?(?:\?.*)?$/, route => route.fulfill({ status: 200, contentType: 'text/html', body: html }));
}

export async function connectOperator(page: Page, token = operatorToken) {
  await page.locator('#hosted-connection').evaluate(element => (element as HTMLDetailsElement).open = true);
  await expect(page.locator('#hosted-origin')).toHaveCount(0);
  await page.getByLabel('Service credential', { exact: true }).fill(token);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page.locator('#hosted-connected')).toBeVisible();
  await expect(page.locator('#hosted-credential')).toHaveValue('');
}
