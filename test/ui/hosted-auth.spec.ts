import { test, expect } from '@playwright/test';
import { emptyActivityResponse, capabilities, configurePlatform, platformOrigin, subscription } from './fixtures.js';

const issuer = 'https://accounts.example.test';
const publishableKey = `pk_test_${Buffer.from('accounts.example.test$').toString('base64')}`;
const authentication = { mode: 'clerk', publishableKey, issuer };

async function mockClerk(page: import('@playwright/test').Page, signedIn: boolean, origin = platformOrigin) {
  await configurePlatform(page, origin, publishableKey);
  await page.route(`${issuer}/npm/**`, route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.addInitScript(initiallySignedIn => {
    let listener = () => {}, tokenNumber = 0;
    const openDialog = (kind: 'sign-in' | 'sign-up') => {
      clerk.__openCalls.push(kind);
      document.querySelector('#mock-clerk-dialog')?.remove();
      const dialog = document.createElement('dialog'); dialog.id = 'mock-clerk-dialog';
      dialog.setAttribute('aria-label', kind === 'sign-in' ? 'Sign in to your account' : 'Create your account');
      const heading = document.createElement('h2'); heading.textContent = kind === 'sign-in' ? 'Sign in to your account' : 'Create your account';
      const complete = document.createElement('button'); complete.textContent = 'Complete authentication';
      complete.onclick = () => { dialog.remove(); clerk.__signIn(); };
      const close = document.createElement('button'); close.textContent = 'Close account dialog'; close.onclick = () => dialog.remove();
      dialog.append(heading, complete, close); document.body.append(dialog); dialog.showModal();
    };
    const clerk: any = {
      user: null, session: null, __openCalls: [],
      load: async () => {},
      addListener: (callback: () => void) => { listener = callback; callback(); },
      mountUserButton: (element: HTMLElement) => {
        const button = document.createElement('button'); button.textContent = 'Account settings'; button.setAttribute('aria-expanded', 'false');
        const menu = document.createElement('div'); menu.hidden = true;
        const signOut = document.createElement('button'); signOut.textContent = 'Sign out'; signOut.onclick = () => clerk.__signOut();
        menu.append(signOut); button.onclick = () => { menu.hidden = !menu.hidden; button.setAttribute('aria-expanded', String(!menu.hidden)); };
        element.replaceChildren(button, menu);
      },
      unmountUserButton: (element: HTMLElement) => element.replaceChildren(),
      openSignIn: () => openDialog('sign-in'), openSignUp: () => openDialog('sign-up'),
      __signIn: (userId = 'user-one', sessionId = 'session-one') => {
        clerk.user = { id: userId, fullName: 'Ada Example', primaryEmailAddress: { emailAddress: 'ada@example.test' } };
        clerk.session = { id: sessionId, getToken: async () => `session-token-${++tokenNumber}` };
        listener();
      },
      __signOut: () => { clerk.user = null; clerk.session = null; listener(); },
      __notify: () => listener(),
    };
    if (initiallySignedIn) clerk.__signIn();
    (window as any).Clerk = clerk;
    (window as any).__internal_ClerkUICtor = function ClerkUI() {};
  }, signedIn);
}

async function serveAccount(page: import('@playwright/test').Page) {
  await page.route(`${platformOrigin}/**`, async route => {
    const path = new URL(route.request().url()).pathname;
    const result = path === '/v1/capabilities' ? { ...capabilities, authentication }
      : path === '/v1/subscription' ? subscription() : emptyActivityResponse(route.request().url()) ?? [];
    expect(['/v1/capabilities', '/v1/subscription', '/v1/workspaces', '/v1/runs', '/v1/analytics']).toContain(path);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
  });
}

async function expectAccountControls(page: import('@playwright/test').Page) {
  await expect(page.locator('#hosted-connection')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeHidden();
  await expect(page.locator('#runtime-settings #hosted-sign-in, #runtime-settings #hosted-sign-up')).toHaveCount(0);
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
      else if (path === '/v1/runs' || path === '/v1/analytics') result = emptyActivityResponse(route.request().url());
      else throw new Error(`Unexpected platform request: ${path}`);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
    });
    await page.goto('/services');
    if (!signedIn) {
      await expect(page.locator('#runtime-state')).toHaveText('Sign in to continue');
      await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeDisabled();
      expect(requests).toEqual([]);
      await expect(page.locator('#account-access')).toBeInViewport();
      await expect(page.locator('#account-access').getByRole('button', { name: 'Create account', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page.getByRole('dialog', { name: 'Sign in to your account' })).toBeVisible();
      await page.getByRole('button', { name: 'Complete authentication' }).click();
    }
    await expect(page.locator('#runtime-state')).toHaveText('Connected to Xentropy');
    await expect(page.locator('#saved-workspaces')).toContainText('Private account workspace');
    await expect(page.locator('#account-identity')).toContainText(/Ada Example|ada@example.test/);
    await expect(page.locator('#account-access').getByRole('button', { name: 'Account settings' })).toBeVisible();
    await expectAccountControls(page);
    await expect(page.locator('#hosted-credential-label')).toBeHidden();
    await expect(page.locator('#hosted-origin')).toHaveCount(0);
    await page.locator('#refresh-workspaces').click();
    const authenticatedPaths = ['/v1/capabilities', '/v1/subscription', '/v1/workspaces', '/v1/runs', '/v1/analytics'];
    // Connection and manual refresh each read every authenticated resource once.
    await expect.poll(() => authenticatedPaths.map(path => requests.filter(request => request.authorization && request.path === path).length)).toEqual([2, 2, 2, 2, 2]);
    const tokens = requests.flatMap(request => request.authorization ? [request.authorization] : []);
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(requests[0]).toEqual({ path: '/v1/capabilities', authorization: undefined });
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain('session-token-');
    expect(await page.locator('body').innerText()).not.toContain('session-token-');
    await page.getByLabel('Name', { exact: true }).fill('My unfinished draft');
    await page.getByLabel('What should this workspace do?').fill('Preserve these instructions after sign-out.');
    await page.locator('#context-files').setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('keep these bytes') });
    await expect(page.locator('#context-list')).toContainText('draft.txt');
    await page.getByRole('button', { name: 'Account settings' }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.locator('#runtime-state')).toHaveText('Sign in to continue');
    await expect(page.locator('#saved-workspaces')).not.toContainText('Private account workspace');
    await expect(page.locator('#workspace-detail')).toBeHidden();
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('My unfinished draft');
    await expect(page.getByLabel('What should this workspace do?')).toHaveValue('Preserve these instructions after sign-out.');
    await expect(page.locator('#context-list')).toContainText('draft.txt');
    await expect(page.locator('#hosted-user-button')).toBeHidden();
    await expect(page.locator('#retry-connection')).toBeHidden();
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
    } else if (path === '/v1/runs' || path === '/v1/analytics') result = emptyActivityResponse(route.request().url());
    else throw new Error(`Unexpected platform request: ${path}`);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
  });
  await page.goto('/services');
  await expect.poll(() => Boolean(stalledSubscription)).toBe(true);
  await expect(page.locator('#runtime-state')).toContainText('Connecting');
  await expect(page.locator('#hosted-auth-status')).toContainText(/signed in/i);
  await expect(page.locator('#retry-connection')).toBeHidden();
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

for (const entry of [{ query: 'sign-in', label: 'Sign in to your account' }, { query: 'sign-up', label: 'Create your account' }]) {
  test(`direct ${entry.query} opens once, and canceling or reopening preserves the draft`, async ({ page }) => {
    await mockClerk(page, false);
    await serveAccount(page);
    await page.goto('/services');
    await page.getByLabel('Name', { exact: true }).fill('Keep my draft');
    await page.getByLabel('What should this workspace do?').fill('Use my uploaded context.');
    await page.locator('#context-files').setInputFiles({ name: 'draft.json', mimeType: 'application/json', buffer: Buffer.from('{"keep":true}') });
    await expect(page.locator('#context-list')).toContainText('draft.json');
    await page.goto(`/services?auth=${entry.query}&source=header#account-access`);
    await expect(page.getByRole('dialog', { name: entry.label })).toBeVisible();
    let url = new URL(page.url());
    expect(url.searchParams.has('auth')).toBe(false); expect(url.searchParams.get('source')).toBe('header'); expect(url.hash).toBe('#account-access');
    expect(await page.evaluate(() => (window as any).Clerk.__openCalls)).toEqual([entry.query]);
    await page.getByRole('button', { name: 'Close account dialog' }).click();
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Keep my draft');
    await expect(page.locator('#context-list')).toContainText('draft.json');
    await page.evaluate(() => (window as any).Clerk.__notify());
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.locator(entry.query === 'sign-up' ? '#hosted-sign-up' : '#hosted-sign-in').click();
    await expect(page.getByRole('dialog', { name: entry.label })).toBeVisible();
    expect(await page.evaluate(() => (window as any).Clerk.__openCalls)).toEqual([entry.query, entry.query]);
    await page.getByRole('button', { name: 'Complete authentication' }).click();
    await expect(page.locator('#runtime-state')).toHaveText('Connected to Xentropy');
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Keep my draft');
    await expect(page.getByLabel('What should this workspace do?')).toHaveValue('Use my uploaded context.');
    await expect(page.locator('#context-list')).toContainText('draft.json');
    await expectAccountControls(page);
  });
}

test('a signed-in direct entry skips the modal and keeps the example, other query values, and hash', async ({ page }) => {
  await mockClerk(page, true);
  await serveAccount(page);
  const demoRequests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/resources/demos/')) demoRequests.push(request.url()); });
  await page.goto('/services?auth=sign-up&example=astronomy-checkout&source=header#account-access');
  await expect(page.locator('#runtime-state')).toHaveText('Connected to Xentropy');
  await expect(page.getByLabel('Name', { exact: true })).not.toHaveValue('');
  await expect(page.locator('#context-list')).toContainText('run.sh');
  expect(demoRequests).toHaveLength(1);
  expect(demoRequests[0]).toContain('/resources/demos/astronomy-checkout.workspace.json');
  expect(await page.evaluate(() => (window as any).Clerk.__openCalls)).toEqual([]);
  const url = new URL(page.url());
  expect(url.searchParams.has('auth')).toBe(false); expect(url.searchParams.has('example')).toBe(false);
  expect(url.searchParams.get('source')).toBe('header'); expect(url.hash).toBe('#account-access');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('an unrecognized auth query never opens a provider flow or navigates elsewhere', async ({ page }) => {
  await mockClerk(page, false);
  await page.goto('/services?auth=https%3A%2F%2Funtrusted.example%2Fredirect&source=header#account-access');
  await expect(page.locator('#hosted-sign-in')).toBeEnabled();
  expect(await page.evaluate(() => (window as any).Clerk.__openCalls)).toEqual([]);
  const url = new URL(page.url());
  expect(url.pathname).toBe('/services'); expect(url.searchParams.get('auth')).toBe('https://untrusted.example/redirect');
  expect(url.searchParams.get('source')).toBe('header'); expect(url.hash).toBe('#account-access');
});

for (const failureStatus of [401, 503]) {
  test(`an account remains signed in after API ${failureStatus} and can retry without another sign-in`, async ({ page }) => {
    await mockClerk(page, true);
    let failSubscription = true, subscriptionReads = 0;
    await page.route(`${platformOrigin}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      let result: unknown, status = 200;
      if (path === '/v1/capabilities') result = { ...capabilities, authentication };
      else if (path === '/v1/subscription') {
        subscriptionReads++;
        status = failSubscription ? failureStatus : 200;
        result = failSubscription ? { error: 'The platform is temporarily unavailable.' } : subscription();
      } else if (path === '/v1/workspaces') result = [];
      else if (path === '/v1/runs' || path === '/v1/analytics') result = emptyActivityResponse(route.request().url());
      else throw new Error(`Unexpected platform request: ${path}`);
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(result) });
    });
    await page.goto('/services');
    await expect(page.locator('#retry-connection')).toBeVisible();
    await expect(page.locator('#hosted-auth-status')).toContainText(/signed in/i);
    await expect(page.locator('#runtime-state')).not.toContainText(/sign in/i);
    await expect(page.locator('#runtime-help')).not.toContainText(/sign in/i);
    await expect(page.locator('#account-identity')).toContainText(/Ada Example|ada@example.test/);
    await expect(page.locator('#hosted-sign-in')).toBeHidden();
    await expect(page.locator('#reload-sign-in')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeDisabled();
    await page.getByLabel('Name', { exact: true }).fill('Draft during outage');
    failSubscription = false;
    await page.getByRole('button', { name: 'Retry connection', exact: true }).click();
    await expect(page.locator('#runtime-state')).toHaveText('Connected to Xentropy');
    await expect(page.locator('#retry-connection')).toBeHidden();
    await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Draft during outage');
    expect(subscriptionReads).toBe(2);
    expect(await page.evaluate(() => (window as any).Clerk.__openCalls)).toEqual([]);
  });
}

test('provider loading failure offers Reload sign-in and keeps the draft when it recovers', async ({ page }) => {
  await mockClerk(page, false);
  let failProvider = true;
  await page.route(`${issuer}/npm/**`, route => failProvider ? route.abort('failed') : route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }));
  await page.goto('/services');
  await expect(page.getByRole('button', { name: 'Reload sign-in', exact: true })).toBeVisible();
  await expect(page.locator('#retry-connection')).toBeHidden();
  await expect(page.locator('#hosted-sign-in')).toBeDisabled();
  await page.getByLabel('Name', { exact: true }).fill('Draft while accounts load');
  failProvider = false;
  await page.getByRole('button', { name: 'Reload sign-in', exact: true }).click();
  await expect(page.locator('#hosted-sign-in')).toBeEnabled();
  await expect(page.locator('#reload-sign-in')).toBeHidden();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Draft while accounts load');
  await page.locator('#hosted-sign-up').click();
  await expect(page.getByRole('dialog', { name: 'Create your account' })).toBeVisible();
});

test('account signup works without a platform endpoint and clearly leaves execution unavailable', async ({ page }) => {
  await mockClerk(page, false, '');
  const platformRequests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/v1/')) platformRequests.push(request.url()); });
  await page.goto('/services?auth=sign-up');
  await expect(page.getByRole('dialog', { name: 'Create your account' })).toBeVisible();
  await page.getByRole('button', { name: 'Complete authentication' }).click();
  await expect(page.locator('#hosted-auth-status')).toContainText(/signed in/i);
  await expect(page.locator('#account-identity')).toContainText(/Ada Example|ada@example.test/);
  await expect(page.locator('#runtime-state')).toContainText(/unavailable/i);
  await expect(page.locator('#runtime-help')).toContainText(/unavailable/i);
  await expect(page.locator('#retry-connection')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Create workspace', exact: true })).toBeDisabled();
  await expectAccountControls(page);
  expect(platformRequests).toEqual([]);
});

for (const viewport of [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'mobile', width: 390, height: 844 }]) {
  test(`${viewport.name} account card exposes primary signup and secondary signin above the workspace`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await mockClerk(page, false);
    await page.goto('/services');
    await expect(page.locator('#hosted-sign-up')).toBeEnabled();
    await expect(page.locator('#hosted-sign-up')).toBeInViewport();
    await expect(page.locator('#hosted-sign-in')).toBeInViewport();
    await expect(page.locator('#hosted-sign-up')).toHaveClass(/primary/);
    const account = await page.locator('#account-access').boundingBox(), library = await page.locator('#workspace-library').boundingBox();
    expect(account!.y + account!.height).toBeLessThanOrEqual(library!.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expectAccountControls(page);
    await page.screenshot({ path: `output/playwright/account-access-${viewport.name}.png`, fullPage: true });
  });
}
