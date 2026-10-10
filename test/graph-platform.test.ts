import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { createPlatform } from '../src/platform/server.js';
import { assertWorkflow, selectedNodes } from '../src/graph/model.js';
const exec = promisify(execFile);
const port = 4317;
const headers = {
    host: `127.0.0.1:${port}`
};
const environment = {
    NODE_ENV: 'test', NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: 'https://api.example.test'
};
test('developer services page serves the React graph entrypoint and public API config', async () => {
    const app = await createPlatform({
        port, environment
    });
    try {
        const response = await app.inject({
            url: '/services', headers
        });
        assert.equal(response.statusCode, 200);
        assert.match(response.headers['content-type']!, /text\/html/);
        assert.match(response.body, /<div id="app"><main id="content">/);
        assert.match(response.body, /<noscript>.*local runner/);
        assert.match(response.body, /type="module" src="\/ui\/app\.js"/);
        assert.match(response.body, /content="https:\/\/api\.example\.test"/);
        assert.doesNotMatch(response.body, /services\.js|prepareCommand|runCommand|workspace-id/i);
        assert.match(response.headers['content-security-policy']!, /frame-ancestors 'none'/);
    }
    finally {
        await app.close();
    }
});
test('developer site has no legacy workspace or server-side workflow execution endpoints', async () => {
    const app = await createPlatform({
        port, environment
    });
    try {
        for (const url of [
            '/v1/workspaces', '/v1/workspaces/old/prepare', '/v1/workspaces/old/run', '/api/run'
        ]) {
            const response = await app.inject({
                url, method: 'POST', headers, payload: {}
            });
            assert.equal(response.statusCode, 404, url);
        }
        for (const url of [
            '/services.js', '/resources/xentropy_agent.py', '/resources/xentropy-agent.py'
        ]) {
            const response = await app.inject({
                url, headers
            });
            assert.equal(response.statusCode, 404, url);
        }
    }
    finally {
        await app.close();
    }
});
test('downloaded local runner is bundled, executable and independent of repository source', async () => {
    await exec(process.execPath, [
        'scripts/build-runner.mjs'
    ]);
    const bundle = await readFile('dist/resources/xentropy-runner.mjs', 'utf8');
    assert.doesNotMatch(bundle, /from\s+["']\.\.?\//);
    assert.doesNotMatch(bundle, /v1\/workspaces|prepareCommand|xentropy_agent\.py/);
    const help = await exec(process.execPath, [
        'dist/resources/xentropy-runner.mjs', '--help'
    ], {
        env: {}
    });
    assert.match(help.stdout, /workflow\.json/);
    assert.match(help.stdout, /XENTROPY_RUNNER_TOKEN/);
    const app = await createPlatform({
        port, environment
    });
    try {
        const response = await app.inject({
            url: '/resources/xentropy-runner.mjs', headers
        });
        assert.equal(response.statusCode, 200);
        assert.match(response.headers['content-type']!, /javascript/);
        assert.equal(response.body, bundle);
    }
    finally {
        await app.close();
    }
});
test('live fixture validates and actually selects real and simulated components with state assertions', async () => {
    const workflow: unknown = JSON.parse(await readFile('test/fixtures/live-smoke.json', 'utf8'));
    assertWorkflow(workflow);
    const testCase = workflow.tests[0];
    const selected = selectedNodes(workflow, testCase);
    assert.ok(workflow.nodes.some(node => selected.has(node.id) && node.mode === 'real'));
    const simulated = workflow.nodes.filter(node => selected.has(node.id) && node.mode === 'simulate');
    assert.equal(simulated.length, 2);
    assert.equal(simulated[0].instanceId, simulated[1].instanceId);
    assert.ok(testCase.assertions.some(assertion => 'path' in assertion && assertion.path === '/callNumber' && assertion.equals === 1));
    assert.ok(testCase.assertions.some(assertion => 'path' in assertion && assertion.path === '/callNumber' && assertion.equals === 2));
});
