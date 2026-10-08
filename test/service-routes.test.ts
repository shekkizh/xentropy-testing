import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatform } from '../src/platform/server.js';

const host = { host: '127.0.0.1:4898' };
test('developer server serves the configured hosted site without local sessions or runtime markers', async () => {
  const key = `pk_test_${Buffer.from('accounts.example.test$').toString('base64')}`;
  const app = await createPlatform({ port: 4898, environment: {
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: key,
    NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: 'https://runtime.example.test',
    CLERK_SECRET_KEY: 'private-clerk-secret', CODEX_API_KEY: 'private-provider-secret',
  } });
  try {
    for (const path of ['/services', '/services/', '/services/index.html', '/services?example=astronomy-checkout']) {
      const page = await app.inject({ url: path, headers: host });
      assert.equal(page.statusCode, 200, path);
      assert.equal(page.headers['set-cookie'], undefined);
      assert.match(page.body, /<meta name="xentropy-service-origin" content="https:\/\/runtime.example.test">/);
      assert.ok(page.body.includes(key));
      assert.doesNotMatch(page.body, /data-runtime="local"|private-clerk-secret|private-provider-secret/);
      const policy = String(page.headers['content-security-policy']);
      assert.match(policy, /connect-src 'self' https:\/\/runtime.example.test https:\/\/accounts.example.test;/);
      assert.match(policy, /script-src 'self' https:\/\/accounts.example.test /);
      assert.doesNotMatch(policy, /127\.0\.0\.1:\*|localhost:\*|connect-src 'self' https:;/); // No blanket HTTPS connection policy.
    }
    for (const path of ['/', '/index.html', '/demo', '/demo/', '/demo/index.html', '/product', '/docs', '/docs/service-workspaces', '/docs/sandbox-service', '/docs/managed-wedge-roadmap', '/resources/']) {
      const response = await app.inject({ url: path, headers: host });
      assert.equal(response.statusCode, 200, path);
      assert.match(response.body, /src="\/ui\/app.js"/, path);
      assert.doesNotMatch(response.body, /data-runtime="local"/);
      assert.equal(response.headers['set-cookie'], undefined);
    }
    for (const path of ['/agents', '/sandbox', '/terms', '/privacy', '/resources/xentropy-vs-postman/']) {
      const response = await app.inject({ url: path, headers: host });
      assert.equal(response.statusCode, 200, path);
      assert.doesNotMatch(response.body, /data-runtime="local"/);
    }
    for (const path of ['/builder', '/docs/not-a-document', '/ui/not-a-built-asset.js']) assert.equal((await app.inject({ url: path, headers: host })).statusCode, 404, path);
    assert.equal((await app.inject({ url: '/services', headers: { host: 'unrelated.example' } })).statusCode, 403);
  } finally { await app.close(); }
});

test('developer server leaves a missing hosted endpoint unconfigured', async () => {
  const app = await createPlatform({ port: 4898, environment: {} });
  try {
    const response = await app.inject({ url: '/services', headers: host });
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /<meta name="xentropy-service-origin" content="">/);
    assert.match(String(response.headers['content-security-policy']), /connect-src 'self';/);
    assert.equal(response.headers['set-cookie'], undefined);
  } finally { await app.close(); }
});

test('retired local registration and workspace routes cannot execute submitted commands or read source paths', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'service-retired-api-'));
  const app = await createPlatform({ port: 4898, environment: {} });
  const source = join(directory, 'source.txt');
  const marker = join(directory, 'executed.txt');
  await writeFile(source, 'original source must be unchanged');
  const spec = { name: 'Retired local execution', instructions: 'Execute the command.', directory, paths: [source], command: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed')`] };
  try {
    const routes = ['/api/bootstrap', '/api/capabilities', '/api/register', '/api/models', '/api/agents', '/api/agents/me', '/api/agents/old/revoke',
      '/api/service-workspaces', '/api/service-workspaces/old', '/api/service-workspaces/old/export', '/api/service-workspaces/old/prepare', '/api/service-workspaces/old/run', '/api/service-workspaces/old/cancel'];
    for (const route of routes) for (const method of ['GET', 'POST'] as const) {
      const response = await app.inject({ method, url: route, headers: { ...host, authorization: 'Bearer xen_retired-local-token', cookie: 'xentropy=retired', 'x-xentropy-csrf': 'retired' }, ...(method === 'POST' ? { payload: spec } : {}) });
      assert.equal(response.statusCode, 404, `${method} ${route}`);
    }
    assert.equal(await readFile(source, 'utf8'), 'original source must be unchanged');
    await assert.rejects(access(marker), { code: 'ENOENT' });
    assert.deepEqual(await readdir(directory), ['source.txt']);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('static developer routes retire downloadable workspace handoffs and retain recorded evidence', async () => {
  const app = await createPlatform({ port: 4898, environment: {} });
  try {
    for (const id of ['astronomy-checkout', 'order-fulfillment']) {
      const template = await app.inject({ url: `/resources/demos/${id}.workspace.json`, headers: host });
      assert.equal(template.statusCode, 200);
      assert.equal(template.headers['content-disposition'], undefined);
      assert.ok(template.json().files.length > 0);
      assert.ok(template.json().instructions.length > 100);
      for (const path of [`/resources/demos/${id}.zip`, `/resources/evidence/workflow-demos/${id}/prepared.workspace.json`]) {
        assert.equal((await app.inject({ url: path, headers: host })).statusCode, 404, path);
      }
      for (const file of ['report.json', 'viewer.jsonl', 'trace-manifest.json', 'sha256.json']) {
        assert.equal((await app.inject({ url: `/resources/evidence/workflow-demos/${id}/${file}`, headers: host })).statusCode, 200);
      }
    }
    assert.equal((await app.inject({ url: '/resources/demos/not-allowlisted.workspace.json', headers: host })).statusCode, 404);
  } finally { await app.close(); }
});
