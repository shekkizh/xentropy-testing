import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile, realpath } from 'node:fs/promises';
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
    for (const path of ['/demo', '/demo/', '/demo/index.html', '/product', '/docs', '/docs/service-workspaces', '/docs/sandbox-service', '/docs/managed-wedge-roadmap', '/resources/']) {
      const response = await app.inject({ url: path, headers: host });
      assert.equal(response.statusCode, 200, path);
      assert.match(response.body, /src="\/ui\/app.js"/, path);
      assert.equal(response.headers['set-cookie'], undefined, `${path} is accessible without creating a runtime session.`);
    }
    assert.equal((await app.inject({ url: '/docs/not-a-document', headers: host })).statusCode, 404);
    assert.equal((await app.inject({ url: '/ui/not-a-built-asset.js', headers: host })).statusCode, 404);
    for (const path of ['/agents', '/sandbox', '/terms', '/privacy', '/resources/xentropy-vs-postman/']) {
      assert.match((await app.inject({ url: path, headers: host })).body, /<body data-runtime="local"/, `${path} uses local navigation.`);
    }
    const session = { ...host, cookie: String(page.headers['set-cookie']).split(';')[0] };
    const bootstrap = (await app.inject({ url: '/api/bootstrap', headers: session })).json();
    const authorized = { ...session, 'x-xentropy-csrf': bootstrap.csrf };
    for (const path of ['/api/components', '/api/workflow', '/api/test-cases', '/api/runs', '/api/hosted', '/templates.json']) assert.equal((await app.inject({ url: path, headers: session })).statusCode, 404);
    const capabilities = (await app.inject({ url: '/api/capabilities', headers: session })).json();
    assert.equal(capabilities.serviceWorkspaces.schemasRequired, false);
    assert.equal(capabilities.serviceWorkspaces.traffic, 'direct-native-interfaces');
    const source = join(directory, 'original-source'); await mkdir(source);
    await writeFile(join(source, 'request.cbor'), Buffer.from([161, 97, 120, 1]));
    await writeFile(join(source, 'client.cjs'), `const fs = require('node:fs'); const assert = require('node:assert/strict'); assert.deepEqual([...fs.readFileSync('request.cbor')],[161,97,120,1]); console.log('Native client passed, no response schema.');`);
    const spec = { name: 'Existing test client', instructions: 'Run the supplied client unchanged.', directory: source, paths: [join(source, 'request.cbor')], command: [process.execPath, 'client.cjs'] };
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
    assert.equal('files' in exported, false);
    assert.equal(exported.directory, await realpath(source));
    assert.deepEqual(exported.paths, await Promise.all(spec.paths.map(path => realpath(path))));
    assert.deepEqual(await readFile(join(source, 'request.cbor')), Buffer.from([161, 97, 120, 1]));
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
    const invalid = await app.inject({ method: 'POST', url: '/api/service-workspaces', headers: agent, payload: { ...spec, files: [{ path: 'source', content: 'must not upload locally' }] } });
    assert.equal(invalid.statusCode, 400);
    assert.equal((await app.inject({ url: '/api/service-workspaces', headers: agent })).json().length, 1);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
