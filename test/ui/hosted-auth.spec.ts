import { test, expect } from '@playwright/test';
import { capabilities, configurePlatform, platformOrigin, subscription } from './fixtures.js';

const issuer = 'https://accounts.example.test';
const publishableKey = `pk_test_${Buffer.from('accounts.example.test$').toString('base64')}`;
const authentication = { mode: 'clerk', publishableKey, issuer };

async function mockClerk(page: import('@playwright/test').Page, signedIn: boolean) {
  await configurePlatform(page, platformOrigin, publishableKey);
  await page.route(`${issuer}/npm/**`, route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.addInitScript(initiallySignedIn => {
    let listener = () => {}, tokenNumber = 0;
    const clerk: any = {
      user: null, session: null,
      load: async () => {},
      addListener: (callback: () => void) => { listener = callback; callback(); },
      mountUserButton: (element: HTMLElement) => { element.textContent = 'Account'; },
      unmountUserButton: (element: HTMLElement) => { element.textContent = ''; },
      openSignIn: () => clerk.__signIn(), openSignUp: () => clerk.__signIn(),
      __signIn: (userId = 'user-one', sessionId = 'session-one') => {
        clerk.user = { id: userId };
        clerk.session = { id: sessionId, getToken: async () => `session-token-${++tokenNumber}` };
        listener();
      },
      __signOut: () => { clerk.user = null; clerk.session = null; listener(); },
    };
    if (initiallySignedIn) clerk.__signIn();
    (window as any).Clerk = clerk;
    (window as any).__internal_ClerkUICtor = function ClerkUI() {};
  }, signedIn);
}

for (const signedIn of [true, false]) {
  test(`${signedIn ? 'existing' : 'new'} account sign-in connects automatically and refreshes session tokens`, async ({ page }) => {
    await mockClerk(page, signedIn);
    const requests: { path: string; authorization?: string }[] = [], errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const record = { id: 'tenant-workspace', name: 'Private account workspace', instructions: 'Only this account can see this.', command: ['sh', 'run.sh'], state: 'ready', output: '' };
    await page.route(`${platformOrigin}/**`, async route => {
      const request = route.request(), path = new URL(request.url()).pathname, authorization = request.headers().authorization;
      requests.push({ path, authorization });
      if (!authorization) expect(path).toBe('/v1/capabilities');
      else expect(authorization).toMatch(/^Bearer session-token-\d+$/);
      let result: unknown;
      if (path === '/v1/capabilities') result = { ...capabilities, authentication };
      else if (path === '/v1/subscription') result = subscription();
      else if (path === '/v1/workspaces') result = [record];
      else throw new Error(`Unexpected platform request: ${path}`);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
    });
    await page.goto('/services');
    if (!signedIn) {
      await expect(page.locator('#runtime-state')).toHaveText('Sign in to continue');
      await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeDisabled();
      expect(requests).toEqual([]);
      await page.locator('#hosted-connection').evaluate(element => (element as HTMLDetailsElement).open = true);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    }
    await expect(page.locator('#runtime-state')).toHaveText('Connected to Xentropy');
    await expect(page.locator('#saved-workspaces')).toContainText('Private account workspace');
    await expect(page.locator('#hosted-credential-label')).toBeHidden();
    await expect(page.locator('#hosted-origin')).toHaveCount(0);
    await page.locator('#refresh-workspaces').click();
    await expect.poll(() => requests.filter(request => request.authorization).length).toBe(6);
    const tokens = requests.flatMap(request => request.authorization ? [request.authorization] : []);
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(requests[0]).toEqual({ path: '/v1/capabilities', authorization: undefined });
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain('session-token-');
    expect(await page.locator('body').innerText()).not.toContain('session-token-');
    await page.evaluate(() => (window as any).Clerk.__signOut());
    await expect(page.locator('#runtime-state')).toHaveText('Sign in to continue');
    await expect(page.locator('#saved-workspaces')).not.toContainText('Private account workspace');
    await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeDisabled();
    expect(errors).toEqual([]);
  });
}

test('account discovery mismatch never sends a session token or falls back to local execution', async ({ page }) => {
  await mockClerk(page, true);
  const authorizations: (string | undefined)[] = [], localRequests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) localRequests.push(request.url()); });
  await page.route(`${platformOrigin}/**`, async route => {
    authorizations.push(route.request().headers().authorization);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...capabilities, authentication: { ...authentication, issuer: 'https://different.example.test' } }) });
  });
  await page.goto('/services');
  await expect(page.locator('#message')).toContainText(/account|authentication/i);
  await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeDisabled();
  await expect(page.locator('#hosted-connected')).toBeHidden();
  expect(authorizations).toEqual([undefined]); expect(localRequests).toEqual([]);
});

test('switching accounts aborts a stalled connection and connects the new account immediately', async ({ page }) => {
  await mockClerk(page, true);
  let stalledSubscription: import('@playwright/test').Route | undefined;
  let subscriptionReads = 0, workspaceReads = 0, cancelledSubscriptions = 0;
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => { if (new URL(request.url()).pathname === '/v1/subscription') cancelledSubscriptions++; });
  await page.route(`${platformOrigin}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    let result: unknown;
    if (path === '/v1/capabilities') result = { ...capabilities, authentication };
    else if (path === '/v1/subscription') {
      subscriptionReads++;
      if (subscriptionReads === 1) { stalledSubscription = route; return; }
      result = subscription(1000000);
    } else if (path === '/v1/workspaces') {
      workspaceReads++;
      result = [{ id: 'new-account-workspace', name: 'New account workspace', instructions: 'Belongs to the second account.', command: ['sh', 'run.sh'], state: 'ready', output: '' }];
    } else throw new Error(`Unexpected platform request: ${path}`);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
  });
  await page.goto('/services');
  await expect.poll(() => Boolean(stalledSubscription)).toBe(true);
  await expect(page.locator('#runtime-state')).toContainText('Connecting');
  await page.evaluate(() => (window as any).Clerk.__signIn('user-two', 'session-two'));
  await expect(page.locator('#runtime-state')).toHaveText('Connected to Xentropy', { timeout: 5000 });
  await expect(page.locator('#saved-workspaces')).toContainText('New account workspace');
  await expect(page.locator('#hosted-remaining-credits')).toHaveText('$4.00');
  await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeEnabled();
  await expect.poll(() => cancelledSubscriptions).toBe(1);
  expect(subscriptionReads).toBe(2); expect(workspaceReads).toBe(1);
  // A late response from the aborted connection cannot replace the new account's balance.
  await stalledSubscription!.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(subscription(4500000)) });
  await expect(page.locator('#hosted-remaining-credits')).toHaveText('$4.00');
  await expect(page.locator('#message')).toContainText('Connected to Xentropy');
  expect(errors).toEqual([]);
});
