import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatform } from '../src/platform/server.js';

test('service workspaces use local/agent authorization and execute files without a JSON contract', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'service-api-'));
  const app = await createPlatform({ directory, port: 4898 });
  const host = { host: '127.0.0.1:4898' };
  try {
    assert.equal((await app.inject({ url: '/api/service-workspaces', headers: host })).statusCode, 401);
    const page = await app.inject({ url: '/services', headers: host });
    assert.equal(page.statusCode, 200);
    assert.match(String(page.headers['content-security-policy']), /connect-src 'self' https: http:\/\/127.0.0.1:\* http:\/\/localhost:\*/);
    assert.equal((await app.inject({ url: '/builder', headers: host })).statusCode, 404);
    assert.match((await app.inject({ url: '/', headers: host })).body, /Describe it. Attach it. Test it./);
    const session = { ...host, cookie: String(page.headers['set-cookie']).split(';')[0] };
    const bootstrap = (await app.inject({ url: '/api/bootstrap', headers: session })).json();
    const authorized = { ...session, 'x-xentropy-csrf': bootstrap.csrf };
    for (const path of ['/api/components', '/api/workflow', '/api/test-cases', '/api/runs', '/api/hosted', '/templates.json']) assert.equal((await app.inject({ url: path, headers: session })).statusCode, 404);
    const capabilities = (await app.inject({ url: '/api/capabilities', headers: session })).json();
    assert.equal(capabilities.serviceWorkspaces.schemasRequired, false);
    assert.equal(capabilities.serviceWorkspaces.traffic, 'direct-native-interfaces');
    const spec = { name: 'Existing test client', instructions: 'Run the supplied client unchanged.', command: [process.execPath, 'client.cjs'], files: [
      { path: 'context/behavior.md', content: '# An ordinary document\nRespond using the native protocol.' },
      { path: 'fixtures/request.cbor', content: Buffer.from([0xa1, 0x61, 0x78, 0x01]).toString('base64'), encoding: 'base64' },
      { path: 'client.cjs', content: `const fs = require('node:fs'); const assert = require('node:assert/strict'); assert.deepEqual([...fs.readFileSync('fixtures/request.cbor')],[161,97,120,1]); console.log('Native client passed, no response schema.');` },
    ] };
    assert.equal((await app.inject({ method: 'POST', url: '/api/service-workspaces', headers: session, payload: spec })).statusCode, 403);
    const registration = (await app.inject({ method: 'POST', url: '/api/register', headers: authorized, payload: { name: 'native-testing-agent' } })).json();
    const agent = { ...host, authorization: `Bearer ${registration.token}` };
    const created = await app.inject({ method: 'POST', url: '/api/service-workspaces', headers: agent, payload: spec });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id;
    const route = `/api/service-workspaces/${id}`;
    assert.equal((await app.inject({ method: 'POST', url: `${route}/run`, headers: { ...agent, origin: 'https://unrelated.example' }, payload: {} })).statusCode, 403);
    const exported = (await app.inject({ url: `${route}/export`, headers: agent })).json();
    assert.equal(exported.instructions, spec.instructions);
    const binary = exported.files.find((file: { path: string }) => file.path === 'fixtures/request.cbor');
    assert.deepEqual(Buffer.from(binary.content, binary.encoding === 'base64' ? 'base64' : 'utf8'), Buffer.from([161, 97, 120, 1]));
    const started = await app.inject({ method: 'POST', url: `${route}/run`, headers: agent, payload: {} });
    assert.equal(started.statusCode, 202, started.body);
    let record = started.json();
    const deadline = Date.now() + 10_000;
    while (record.state === 'running' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 30));
      record = (await app.inject({ url: route, headers: agent })).json();
    }
    assert.equal(record.state, 'passed', JSON.stringify(record));
    assert.match(record.output, /Native client passed/);
    const invalid = await app.inject({ method: 'POST', url: '/api/service-workspaces', headers: agent, payload: { ...spec, files: [{ path: '../outside', content: 'invalid' }] } });
    assert.equal(invalid.statusCode, 400);
    assert.equal((await app.inject({ url: '/api/service-workspaces', headers: agent })).json().length, 1);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
