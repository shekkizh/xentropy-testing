import { test, expect } from '@playwright/test';
import { exampleWorkflow } from '../../src/graph/example.js';
import type { Run, Workflow } from '../../src/graph/model.js';
test('build service context, compose components and reject invalid graph imports', async ({ page }) => {
    await page.goto('/services');
    await expect(page.getByRole('heading', {
        name: 'Build services. Connect workflows. Test end to end.'
    })).toBeVisible();
    await page.getByRole('button', {
        name: '+ Add service', exact: true
    }).click();
    await page.getByLabel('Service name', {
        exact: true
    }).fill('Inventory');
    await page.getByLabel('Behavior instructions').fill('Reserve inventory and return an available flag.');
    await page.getByRole('button', {
        name: 'graph', exact: true
    }).click();
    await page.getByRole('button', {
        name: '+ Add component'
    }).click();
    await expect(page.getByLabel('Workflow DAG').getByText('Inventory')).toBeVisible();
    await page.getByRole('button', {
        name: '+ Add component'
    }).click();
    await expect(page.getByLabel('Workflow DAG').getByRole('button')).toHaveCount(2);
    await page.getByRole('button', {
        name: '+ Add binding'
    }).click();
    await page.getByLabel('Target pointer').fill('/quantity');
    await page.getByLabel('Source pointer').fill('/quantity');
    await page.getByRole('button', {
        name: 'tests', exact: true
    }).click();
    await page.getByRole('button', {
        name: '+ Add assertion'
    }).click();
    await expect(page.getByLabel('Expected value (JSON)')).toBeVisible();
    const invalid = {
        ...exampleWorkflow, nodes: exampleWorkflow.nodes.map(node => ({
            ...node, dependsOn: [
                node.id
            ]
        }))
    };
    await page.getByLabel('Import JSON').setInputFiles({
        name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(invalid))
    });
    await expect(page.getByRole('alert').first()).toContainText('Invalid dependency');
    await expect(page.getByRole('button', {
        name: 'Run test', exact: true
    })).toBeDisabled();
});
test('browser runner binds parallel outputs into a join and displays durable API evidence', async ({ page }) => {
    let run: Run;
    let workflow: Workflow = structuredClone(exampleWorkflow);
    const invocations: Record<string, unknown>[] = [];
    let pending = false;
    let runAdmissions = 0;
    let cancellations = 0;
    let recoverable = false;
    await page.addInitScript(() => {
        (window as any).Clerk = {
            user: {
                id: 'test_user'
            }, session: {
                getToken: async () => (window as any).Clerk.user.id === 'test_user' ? 'test-token' : 'other-token'
            }, load: async () => {
            }, addListener: (callback: () => void) => {
                (window as any).accountChanged = callback;
                return () => {
                };
            }, openSignIn: () => {
            }, openSignUp: () => {
            }, signOut: async () => {
            }
        };
    });
    await page.route('**/services?example=checkout', async (route) => {
        const response = await route.fetch();
        let html = await response.text();
        html = html.replace('name="xentropy-clerk-publishable-key" content=""', `name="xentropy-clerk-publishable-key" content="pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}"`);
        await route.fulfill({
            response, body: html
        });
    });
    await page.route('**/v1/graph/**', async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const body = request.postDataJSON();
        expect(new URL(request.url()).origin).toBe('http://127.0.0.1:4319');
        if (request.headers().authorization === 'Bearer other-token') {
            await route.fulfill({
                json: path.endsWith('/workflows') ? {
                    workflows: []
                } : path.endsWith('/runs') ? {
                    runs: []
                } : {
                    tokens: []
                }
            });
            return;
        }
        let output: unknown = {};
        if (path.endsWith('/capabilities'))
            output = {
                invocationCredits: 1, maxRunCredits: 20, model: 'test-model', auth: {
                    provider: 'clerk', publishableKey: `pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}`
                }
            };
        else if (path.endsWith('/workflows')) {
            if (request.method() === 'POST') {
                workflow = body;
                output = workflow;
            }
            else
                output = {
                    workflows: [
                        workflow
                    ]
                };
        }
        else if (path.endsWith('/tokens'))
            output = {
                tokens: []
            };
        else if (path.endsWith('/runs')) {
            if (request.method() === 'POST') {
                runAdmissions++;
                run = {
                    id: 'run_test', workflow: body.workflow, testCase: body.workflow.tests.find((item: any) => item.id === body.testCaseId), location: 'browser', status: 'running', nodes: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
                };
                output = run;
            }
            else
                output = {
                    runs: run ? [
                        run
                    ] : []
                };
        }
        else if (path.endsWith('/invocations')) {
            invocations.push(body);
            output = {
                id: `invoke_${body.nodeId}`, status: pending ? 'running' : 'completed', output: body.nodeId === 'reserve' ? {
                    reserved: true, quantity: 2
                } : body.nodeId === 'quote' ? {
                    cost: 5, currency: 'USD'
                } : {
                    accepted: true, total: 45
                }
            };
        }
        else if (path.includes('/invocations/'))
            output = {
                id: 'pending', status: 'running'
            };
        else if (path.endsWith('/cancel')) {
            cancellations++;
            run.status = 'cancelled';
            output = run;
        }
        else if (path.includes('/nodes/')) {
            run.nodes[body.result.nodeId] = body.result;
            output = body.result;
        }
        else if (path.endsWith('/finish')) {
            run.status = body.status;
            output = run;
        }
        else if (path.endsWith('/heartbeat'))
            output = {
                ok: true
            };
        else {
            if (recoverable) {
                run.status = 'interrupted';
                recoverable = false;
            }
            output = run;
        }
        if (path.endsWith('/invocations') && !pending)
            run.nodes[body.nodeId] = {
                nodeId: body.nodeId, status: 'passed', source: 'simulate', input: body.input, output: (output as any).output
            };
        await route.fulfill({
            json: output
        });
    });
    await page.goto('/services?example=checkout');
    await expect(page.getByText('Signed in', {
        exact: true
    })).toBeVisible();
    await page.getByRole('button', {
        name: 'graph', exact: true
    }).click();
    await page.getByRole('button', {
        name: 'Run test', exact: true
    }).click();
    await expect(page.getByRole('heading', {
        name: 'Domestic order · passed'
    })).toBeVisible();
    expect(invocations.find(item => item.nodeId === 'checkout')?.input).toEqual({
        reservation: true, quantity: 2, shippingCost: 5
    });
    await expect(page.getByText('checkout · passed · simulate', {
        exact: true
    })).toBeVisible();
    await page.getByRole('button', {
        name: 'local access', exact: true
    }).click();
    await expect(page.getByLabel('Local runner command')).toContainText(`npm run graph:run -- './${workflow.id}.json'`);
    run!.status = 'running';
    await page.reload();
    await page.getByRole('button', {
        name: 'results', exact: true
    }).click();
    await page.getByRole('complementary').getByRole('button').filter({
        hasText: 'Domestic order'
    }).click();
    await expect(page.getByRole('button', {
        name: 'Check recovery'
    })).toBeVisible();
    recoverable = true;
    await page.getByRole('button', {
        name: 'Check recovery'
    }).click();
    await expect(page.getByRole('button', {
        name: 'Resume interrupted run'
    })).toBeVisible();
    await page.getByRole('button', {
        name: 'Resume interrupted run'
    }).click();
    await expect(page.getByRole('heading', {
        name: 'Domestic order · passed'
    })).toBeVisible();
    expect(invocations).toHaveLength(3);
    await page.getByRole('button', {
        name: 'tests', exact: true
    }).click();
    await page.getByLabel('Workflow input (JSON)').fill('{invalid');
    await expect(page.getByRole('button', {
        name: 'Save workflow'
    })).toBeDisabled();
    await expect(page.getByRole('button', {
        name: 'Run test', exact: true
    })).toBeDisabled();
    await expect(page.getByRole('button', {
        name: 'graph', exact: true
    })).toBeDisabled();
    await page.getByLabel('Workflow input (JSON)').fill(JSON.stringify(exampleWorkflow.tests[0].input));
    pending = true;
    const suite = {
        ...exampleWorkflow, tests: [
            exampleWorkflow.tests[0], {
                ...exampleWorkflow.tests[0], id: 'second', name: 'Second case'
            }
        ]
    };
    page.once('dialog', dialog => dialog.accept());
    await page.getByLabel('Import JSON').setInputFiles({
        name: 'suite.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(suite))
    });
    await page.getByRole('button', {
        name: 'Run suite', exact: true
    }).click();
    await expect.poll(() => invocations.length).toBeGreaterThan(3);
    await expect(page.getByRole('complementary').getByRole('button').filter({
        hasText: 'Domestic order'
    })).toBeDisabled();
    await page.getByRole('button', {
        name: 'Cancel run', exact: true
    }).click();
    await expect(page.getByRole('button', {
        name: 'Run suite', exact: true
    })).toBeEnabled();
    expect(runAdmissions).toBe(2);
    expect(cancellations).toBeGreaterThan(0);
    await page.evaluate(() => {
        (window as any).Clerk.user = {
            id: 'other_user'
        };
        (window as any).accountChanged();
    });
    await expect(page.getByLabel('Workflow name')).toHaveValue('My service workflow');
    await expect(page.getByRole('heading', {
        name: 'No run selected'
    })).toBeVisible();
    await expect(page.getByText('run_test', {
        exact: true
    })).toHaveCount(0);
});
test('mismatched platform account never receives a bearer token', async ({ page }) => {
    const requests: string[] = [];
    await page.addInitScript(() => {
        (window as any).Clerk = {
            user: {
                id: 'user'
            }, session: {
                getToken: async () => 'must-not-send'
            }, load: async () => {
            }, addListener: () => () => {
            }
        };
    });
    await page.route('**/services', async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace('name="xentropy-clerk-publishable-key" content=""', `name="xentropy-clerk-publishable-key" content="pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}"`);
        await route.fulfill({
            response, body
        });
    });
    await page.route('**/v1/graph/**', async (route) => {
        if (route.request().headers().authorization)
            requests.push(route.request().headers().authorization);
        await route.fulfill({
            json: {
                auth: {
                    provider: 'clerk', publishableKey: 'wrong-account'
                }
            }
        });
    });
    await page.goto('/services');
    await expect(page.getByRole('alert')).toContainText('does not match this account configuration');
    expect(requests).toEqual([]);
});
async function signedInPage(page: import('@playwright/test').Page) {
    const key = `pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}`;
    await page.addInitScript(() => {
        (window as any).Clerk = {
            user: {
                id: 'account_a'
            }, session: {
                getToken: async () => 'test-token'
            }, load: async () => {
            }, addListener: (callback: () => void) => {
                (window as any).accountChanged = callback;
                return () => {
                };
            }, openSignIn: () => {
            }, openSignUp: () => {
            }
        };
    });
    await page.route('**/services*', async (route) => {
        const response = await route.fetch();
        await route.fulfill({
            response, body: (await response.text()).replace('name="xentropy-clerk-publishable-key" content=""', `name="xentropy-clerk-publishable-key" content="${key}"`)
        });
    });
    await page.route('**/v1/graph/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        await route.fulfill({
            json: path.endsWith('/capabilities') ? {
                auth: {
                    provider: 'clerk', publishableKey: key
                }
            } : path.endsWith('/workflows') ? {
                workflows: []
            } : path.endsWith('/runs') ? {
                runs: []
            } : {
                tokens: []
            }
        });
    });
}
test('pending context and import reads cannot cross account or editor ownership', async ({ page }) => {
    await signedInPage(page);
    await page.goto('/services');
    await expect(page.getByText('Signed in', {
        exact: true
    })).toBeVisible();
    await page.getByRole('button', {
        name: '+ Add service', exact: true
    }).click();
    await page.getByLabel('Service name', {
        exact: true
    }).fill('Private account A service');
    await page.evaluate(() => {
        const original = File.prototype.text;
        File.prototype.text = function () {
            if (this.name === 'secret-context.txt')
                return new Promise<string>(resolve => {
                    (window as any).releaseContext = () => resolve('Private account A secret context');
                });
            if (this.name === 'delayed.json')
                return new Promise<string>(resolve => {
                    (window as any).releaseImport = (value: string) => resolve(value);
                });
            return original.call(this);
        };
    });
    await page.getByLabel('Attach files').setInputFiles({
        name: 'secret-context.txt', mimeType: 'text/plain', buffer: Buffer.from('private')
    });
    await page.evaluate(() => {
        (window as any).Clerk.user = {
            id: 'account_b'
        };
        (window as any).accountChanged();
    });
    await page.getByRole('button', {
        name: '+ Add service', exact: true
    }).click();
    await page.getByLabel('Service name', {
        exact: true
    }).fill('Account B service');
    await page.evaluate(() => {
        (window as any).releaseContext();
    });
    await expect(page.getByLabel('Service name', {
        exact: true
    })).toHaveValue('Account B service');
    await expect(page.getByText('secret-context.txt', {
        exact: true
    })).toHaveCount(0);
    await page.getByLabel('Import JSON').setInputFiles({
        name: 'delayed.json', mimeType: 'application/json', buffer: Buffer.from('{}')
    });
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', {
        name: 'New', exact: true
    }).click();
    await page.getByLabel('Workflow name').fill('Replacement draft');
    await page.evaluate(value => (window as any).releaseImport(value), JSON.stringify(exampleWorkflow));
    await expect(page.getByLabel('Workflow name')).toHaveValue('Replacement draft');
    await page.getByRole('button', {
        name: '+ Add service', exact: true
    }).click();
    await page.getByLabel('Attach files').setInputFiles({
        name: 'secret-context.txt', mimeType: 'text/plain', buffer: Buffer.from('private')
    });
    await page.getByRole('button', {
        name: 'graph', exact: true
    }).click();
    await page.evaluate(() => {
        (window as any).releaseContext();
    });
    await page.getByRole('button', {
        name: 'services', exact: true
    }).click();
    await expect(page.getByText('secret-context.txt', {
        exact: true
    })).toHaveCount(0);
});
test('cancel releases a stalled run admission and recovery reuses its exact key', async ({ page }) => {
    await signedInPage(page);
    const keys: string[] = [];
    let release: () => void = () => {
    };
    let cancellation = 0;
    let record: Run | undefined;
    await page.route('**/v1/graph/runs', async (route) => {
        if (route.request().method() !== 'POST') {
            await route.fallback();
            return;
        }
        const request = route.request();
        const body = request.postDataJSON();
        const key = request.headers()['idempotency-key'];
        keys.push(key);
        record ??= {
            id: 'uncertain-run', workflow: body.workflow, testCase: body.workflow.tests[0], location: 'browser', status: 'running', nodes: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        };
        if (keys.length === 1)
            await new Promise<void>(resolve => {
                release = resolve;
            });
        await route.fulfill({
            json: record
        }).catch(() => {
        });
    });
    await page.route('**/v1/graph/runs/uncertain-run/cancel', async (route) => {
        cancellation++;
        record!.status = 'cancelled';
        await route.fulfill({
            json: record
        });
    });
    await page.goto('/services?example=checkout');
    await expect(page.getByText('Signed in', {
        exact: true
    })).toBeVisible();
    await page.getByRole('button', {
        name: 'Run test', exact: true
    }).click();
    await expect.poll(() => keys.length).toBe(1);
    await page.getByRole('button', {
        name: 'Cancel run', exact: true
    }).click();
    await expect(page.getByRole('heading', {
        name: 'Run creation needs recovery'
    })).toBeVisible();
    await expect(page.getByRole('button', {
        name: 'Cancel run', exact: true
    })).toHaveCount(0);
    await page.getByRole('button', {
        name: 'Recover pending run', exact: true
    }).click();
    await expect(page.getByRole('heading', {
        name: 'Domestic order · cancelled'
    })).toBeVisible();
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(cancellation).toBe(1);
    release();
});
test('mobile editor fits viewport and named edit controls are keyboard reachable', async ({ page }) => {
    await page.setViewportSize({
        width: 390, height: 844
    });
    await page.goto('/services?example=checkout');
    await page.getByRole('button', {
        name: 'graph', exact: true
    }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(page.getByRole('button', {
        name: 'Delete component'
    })).toBeVisible();
    await page.getByRole('button', {
        name: 'services', exact: true
    }).click();
    await page.getByLabel('Operation name', {
        exact: true
    }).fill('Updated operation');
    await page.getByLabel('Operation name', {
        exact: true
    }).press('Tab');
    await expect(page.getByLabel('Input JSON Schema')).toBeFocused();
    await expect(page.getByRole('button', {
        name: 'Delete service', exact: true
    })).toBeVisible();
    await page.getByRole('button', {
        name: 'tests', exact: true
    }).click();
    await expect(page.getByRole('button', {
        name: 'Delete test case', exact: true
    })).toBeVisible();
});

test('disabled actions explain prerequisites and a gallery fork can sign in without losing edits', async ({ page }) => {
    await page.addInitScript(() => {
        const clerk: any = { load: async () => {}, addListener: (fn: () => void) => { clerk.changed = fn; return () => {}; }, openSignUp: () => { clerk.openSignIn(); }, openSignIn: () => {
            clerk.user = { id: 'feedback-user' }; clerk.session = { getToken: async () => 'feedback-token' }; clerk.changed();
        } };
        (window as any).Clerk = clerk;
    });
    await page.route('**/services?example=checkout', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: (await response.text()).replace('name="xentropy-clerk-publishable-key" content=""', `name="xentropy-clerk-publishable-key" content="pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}"`) });
    });
    await page.route('**/v1/graph/**', route => route.fulfill({ json: { workflows: [], runs: [], tokens: [], auth: { provider: 'clerk', publishableKey: `pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}` } } }));
    await page.goto('/services?example=checkout');
    const run = page.getByRole('button', { name: 'Run test', exact: true });
    await expect(run).toBeDisabled();
    await expect(run).toHaveAccessibleDescription('Sign in or create an account to run tests.');
    await expect(page.getByRole('button', { name: 'Save workflow', exact: true })).toHaveAccessibleDescription('Sign in or create an account to save this workflow.');
    await page.getByLabel('Workflow name').fill('My edited fork');
    await page.getByRole('link', { name: 'Sign in / create account' }).click();
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(run).toBeEnabled();
    await expect(run).not.toHaveAttribute('aria-describedby');
    await expect(page.getByLabel('Workflow name')).toHaveValue('My edited fork');
    await page.getByRole('button', { name: 'tests', exact: true }).click();
    await page.getByLabel('Workflow input (JSON)').fill('{');
    await expect(run).toBeDisabled();
    await expect(run).toHaveAccessibleDescription('Correct invalid JSON in the current editor first.');
    await page.getByLabel('Workflow input (JSON)').fill('{}');
    await expect(run).toBeEnabled();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await expect(run).toHaveAccessibleDescription(/Resolve .* setup issue/);
    await page.getByRole('button', { name: 'graph', exact: true }).click();
    await expect(page.getByRole('button', { name: '+ Add component', exact: true })).toHaveAccessibleDescription('Add a service before adding a component.');
});

test('failed historical runs explain the component, assertion mismatch, skipped work and downloadable evidence', async ({ page }) => {
    const workflow = structuredClone(exampleWorkflow);
    workflow.dependencies = [{ id: 'inventory-api', serviceId: 'inventory', operationId: 'reserve', instanceId: 'inventory-main', path: '/reserve', port: 4811, env: 'INVENTORY_BASE_URL' }];
    const record: Run = {
        id: 'failure-evidence', runnerErrors: [{ nodeId: 'checkout', message: 'Run credit budget exhausted' }], workflow, testCase: workflow.tests[0], location: 'local', status: 'failed', createdAt: '2026-10-10T10:00:00.000Z', updatedAt: '2026-10-10T10:00:02.000Z',
        dependencyCalls: [{ id: 'dependency-call-1', dependencyId: 'inventory-api', status: 'completed', input: { sku: 'widget', quantity: 2 }, output: { reserved: true }, createdAt: '2026-10-10T10:00:00.200Z', finishedAt: '2026-10-10T10:00:00.800Z' }],
        nodes: {
            reserve: { nodeId: 'reserve', status: 'failed', source: 'simulate', input: { quantity: 2 }, output: { reserved: false }, error: 'Assertion failed at /reserved', startedAt: '2026-10-10T10:00:00.100Z', finishedAt: '2026-10-10T10:00:01.100Z' },
            quote: { nodeId: 'quote', status: 'failed', source: 'real', input: {}, output: { error: '<script>alert("unsafe")</script>' }, httpStatus: 503, error: 'Unexpected HTTP 503', startedAt: '2026-10-10T10:00:00.100Z', finishedAt: '2026-10-10T10:00:01.500Z' },
            checkout: { nodeId: 'checkout', status: 'skipped', source: 'simulate' }
        }
    };
    await page.addInitScript(() => { (window as any).Clerk = { user: { id: 'feedback-user' }, session: { getToken: async () => 'feedback-token' }, load: async () => {}, addListener: () => () => {} }; });
    await page.route('**/services', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: (await response.text()).replace('name="xentropy-clerk-publishable-key" content=""', `name="xentropy-clerk-publishable-key" content="pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}"`) });
    });
    await page.route('**/v1/graph/**', route => {
        const path = new URL(route.request().url()).pathname;
        return route.fulfill({ json: path.endsWith('/runs') ? { runs: [record] } : path.endsWith('/failure-evidence') ? record : { workflows: [], tokens: [], auth: { provider: 'clerk', publishableKey: `pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}` } } });
    });
    await page.goto('/services');
    await page.getByRole('button', { name: 'results', exact: true }).click();
    await page.getByRole('complementary').getByRole('button').filter({ hasText: 'Domestic order' }).click();
    await expect(page.getByRole('region', { name: 'Failure details' })).toContainText('reserve: Assertion failed at /reserved');
    await expect(page.getByRole('region', { name: 'Failure details' })).toContainText('quote: Unexpected HTTP 503');
    const reserve = page.locator('#result-reserve');
    await expect(reserve).toContainText('Duration: 1000 ms');
    await expect(reserve).toContainText('Failed · Output /reserved');
    await expect(reserve).toContainText('Expectedtrue');
    await expect(reserve).toContainText('Actualfalse');
    await expect(page.locator('#result-checkout')).toContainText('Runner reported: Run credit budget exhausted');
    await expect(page.locator('#result-checkout')).toContainText('Not evaluated');
    await expect(page.locator('#result-checkout')).toContainText('dependencies that did not pass: reserve, quote');
    await expect(page.locator('#result-quote pre').last()).toHaveText(JSON.stringify(record.nodes.quote.output, null, 2));
    await expect(page.locator('#result-quote script')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Execution log' })).toContainText('quote failed · HTTP 503');
    await expect(page.getByRole('region', { name: 'Dependency call results' })).toContainText('Inventory · completed');
    await expect(page.getByRole('region', { name: 'Dependency call results' }).getByText(JSON.stringify(record.dependencyCalls![0].input, null, 2), { exact: true })).toBeVisible();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download run results' }).click();
    const evidence = await download;
    expect(evidence.suggestedFilename()).toBe('failure-evidence-results.json');
    const stream = await evidence.createReadStream();
    const chunks = [];
    for await (const chunk of stream!) chunks.push(chunk);
    expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual(record);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: 'test-results/workflow-failure-mobile.png', fullPage: true });
});

test('draft safeguards retain malformed JSON, confirm replacement, and keep graph references editable', async ({ page }) => {
    await page.goto('/services');
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Run test', exact: true })).toHaveAccessibleDescription(/Account access is unavailable/);
    await page.getByRole('button', { name: '+ Add service', exact: true }).click();
    await page.getByLabel('Service name', { exact: true }).fill('Keep my service');
    const schema = page.getByLabel('Input JSON Schema');
    await schema.fill('{"type":');
    await expect(schema).toHaveValue('{"type":');
    await expect(schema).toHaveAccessibleDescription('Enter valid JSON before saving or running.');
    await expect(page.getByRole('button', { name: '+ Add service', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Export JSON', exact: true })).toBeDisabled();
    page.once('dialog', dialog => dialog.dismiss());
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await expect(schema).toHaveValue('{"type":');
    page.once('dialog', dialog => dialog.dismiss());
    await page.getByRole('link', { name: 'Browse workflow gallery', exact: true }).click();
    await expect(page).toHaveURL(/\/services$/);
    await expect(schema).toHaveValue('{"type":');
    const importDismissed = new Promise<void>(resolve => page.once('dialog', async dialog => { await dialog.dismiss(); resolve(); }));
    await page.getByLabel('Import JSON').setInputFiles({ name: 'workflow.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exampleWorkflow)) });
    await importDismissed;
    await expect(schema).toHaveValue('{"type":');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Create your first service agent' })).toBeVisible();
    await page.getByLabel('Import JSON').setInputFiles({ name: 'workflow.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(exampleWorkflow)) });
    await expect(page.getByRole('button', { name: 'Delete service', exact: true })).toHaveAccessibleDescription(/used by a component/);
    await expect(page.getByRole('button', { name: 'Remove operation', exact: true })).toBeDisabled();
    await page.getByLabel('Operation ID', { exact: true }).fill('renamed_operation');
    await page.getByRole('button', { name: 'graph', exact: true }).click();
    await expect(page.getByRole('combobox', { name: 'Operation', exact: true })).toHaveValue('renamed_operation');
    await expect(page.getByRole('button', { name: 'Delete component', exact: true })).toHaveAccessibleDescription(/referenced by dependencies, bindings, or tests/);
    await page.getByRole('combobox', { name: 'Execution', exact: true }).selectOption('real');
    await page.getByLabel('Public headers (JSON; no credentials)').fill('{');
    await expect(page.getByRole('combobox', { name: 'Execution', exact: true })).toBeDisabled();
    await expect(page.getByLabel('Workflow DAG').getByRole('button').first()).toBeDisabled();
    await page.getByLabel('Public headers (JSON; no credentials)').fill('{}');
    await page.getByRole('combobox', { name: 'Execution', exact: true }).selectOption('simulate');
    await page.getByRole('button', { name: 'tests', exact: true }).click();
    await page.getByLabel('Expected value (JSON)').first().fill('{');
    await expect(page.getByLabel('Assertion kind').first()).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Remove assertion', exact: true }).first()).toBeDisabled();
    await expect(page.getByLabel('Test case to run')).toBeDisabled();
    await expect(page.getByRole('button', { name: '+ Add test case', exact: true })).toBeDisabled();
});

test('a delayed save preserves newer edits and sign-out can retain the draft', async ({ page }) => {
    let releaseSave: () => void = () => {};
    let saving = false;
    let stored = structuredClone(exampleWorkflow);
    const saveWait = new Promise<void>(resolve => { releaseSave = resolve; });
    await page.addInitScript(() => {
        (window as any).signOutCalls = 0;
        (window as any).Clerk = {
            user: { id: 'draft_owner' }, session: { getToken: async () => 'test-token' },
            load: async () => {}, addListener: () => () => {}, openSignIn: () => {}, openSignUp: () => {},
            signOut: async () => { (window as any).signOutCalls++; }
        };
    });
    await page.route('**/services?example=checkout', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: (await response.text()).replace('name="xentropy-clerk-publishable-key" content=""', `name="xentropy-clerk-publishable-key" content="pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}"`) });
    });
    await page.route('**/v1/graph/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/workflows') && route.request().method() === 'POST') {
            stored = { ...route.request().postDataJSON(), revision: 2 };
            saving = true;
            await saveWait;
            await route.fulfill({ json: stored });
        } else await route.fulfill({ json: path.endsWith('/workflows') ? { workflows: [stored] } : { runs: [], tokens: [], auth: { provider: 'clerk', publishableKey: `pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}` } } });
    });
    await page.goto('/services?example=checkout');
    await page.getByLabel('Workflow name').fill('Submitted version');
    await page.getByRole('button', { name: 'Save workflow', exact: true }).click();
    await expect.poll(() => saving).toBe(true);
    await page.getByLabel('Workflow name').fill('Newer unsaved version');
    releaseSave();
    await expect(page.getByRole('alert')).toContainText('Your newer edits are still in this tab');
    await expect(page.getByLabel('Workflow name')).toHaveValue('Newer unsaved version');
    page.once('dialog', dialog => dialog.dismiss());
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    expect(await page.evaluate(() => (window as any).signOutCalls)).toBe(0);
    await expect(page.getByLabel('Workflow name')).toHaveValue('Newer unsaved version');
});

test('dependency endpoint configuration survives save and export, requires the local runner, and preserves operation references', async ({ page }) => {
    await signedInPage(page);
    let stored: Workflow | undefined;
    let admissions = 0;
    await page.route('**/v1/graph/workflows', async route => {
        if (route.request().method() === 'POST') {
            stored = { ...route.request().postDataJSON(), revision: 2 };
            await route.fulfill({ json: stored });
        } else await route.fulfill({ json: { workflows: stored ? [stored] : [] } });
    });
    await page.route('**/v1/graph/runs', async route => {
        if (route.request().method() === 'POST') admissions++;
        await route.fulfill({ json: { runs: [] } });
    });
    await page.goto('/services?example=checkout');
    const run = page.getByRole('button', { name: 'Run test', exact: true });
    await expect(run).toBeEnabled();
    await page.getByRole('button', { name: 'local access', exact: true }).click();
    await page.getByRole('button', { name: '+ Add dependency endpoint', exact: true }).click();
    await page.getByLabel('Simulated service', { exact: true }).selectOption('inventory');
    await page.getByLabel('Dependency instance ID', { exact: true }).fill('inventory-main');
    await page.getByLabel('Request path', { exact: true }).fill('/reserve');
    await page.getByLabel('Local port', { exact: true }).fill('4811');
    await page.getByLabel('Base URL environment variable', { exact: true }).fill('INVENTORY_BASE_URL');
    await page.getByLabel('Response format', { exact: true }).selectOption('http');
    await expect(run).toBeDisabled();
    await expect(run).toHaveAccessibleDescription('Dependency endpoints require the local runner. Configure your service and export the workflow from Local access.');
    await expect(page.getByRole('button', { name: 'Run suite', exact: true })).toBeDisabled();
    await expect(page.getByLabel('Service environment configuration')).toHaveText('export INVENTORY_BASE_URL=http://127.0.0.1:4811');
    await expect(page.getByText('Changing a variable in the runner’s terminal cannot reconfigure an already running service.', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'services', exact: true }).click();
    await page.getByLabel('Operation ID', { exact: true }).fill('reserve-stock');
    await page.getByRole('button', { name: 'local access', exact: true }).click();
    await expect(page.getByLabel('Dependency operation', { exact: true })).toHaveValue('reserve-stock');
    await page.getByRole('button', { name: 'Save workflow', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Workflow saved.');
    expect(stored?.dependencies).toEqual([expect.objectContaining({
        serviceId: 'inventory', operationId: 'reserve-stock', instanceId: 'inventory-main',
        path: '/reserve', port: 4811, env: 'INVENTORY_BASE_URL', responseMode: 'http'
    })]);
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export JSON', exact: true }).click();
    const exported = await download;
    const stream = await exported.createReadStream();
    const chunks = [];
    for await (const chunk of stream!) chunks.push(chunk);
    const json = Buffer.concat(chunks);
    expect(JSON.parse(json.toString()).dependencies).toEqual(stored?.dependencies);
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await page.getByLabel('Import JSON').setInputFiles({ name: 'dependencies.json', mimeType: 'application/json', buffer: json });
    await page.getByRole('button', { name: 'local access', exact: true }).click();
    await expect(page.getByLabel('Local port', { exact: true })).toHaveValue('4811');
    await expect(page.getByLabel('Response format', { exact: true })).toHaveValue('http');
    await expect(run).toBeDisabled();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: 'test-results/dependency-endpoints-mobile.png', fullPage: true });
    await page.getByRole('button', { name: 'Remove dependency endpoint', exact: true }).click();
    await expect(run).toBeEnabled();
    expect(admissions).toBe(0);
    const unusualFilename = { ...stored!, id: "my team's $(whoami) workflow" };
    page.once('dialog', dialog => dialog.accept());
    await page.getByLabel('Import JSON').setInputFiles({ name: 'filename.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(unusualFilename)) });
    await page.getByRole('button', { name: 'local access', exact: true }).click();
    await expect(page.getByLabel('Local runner command')).toContainText("npm run graph:run -- './my team'\\''s $(whoami) workflow.json'");
    await expect(page.getByLabel('Local runner command')).toContainText("export XENTROPY_API_URL='http://127.0.0.1:4319'");
});
