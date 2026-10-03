import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, readdir, mkdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatform } from '../src/platform/server.js';
import { templateLibrary } from '../src/templates.js';
import { AgentRegistry } from '../src/platform/agents.js';
import { importWorkspace, type WorkspaceBundle } from '../src/platform/workspaces.js';
import { Catalog } from '../src/platform/storage.js';

test('an agent registers once, imports a context-defined workflow atomically, and loses access on revoke', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-agent-test-'));
  const app = await createPlatform({ directory, port: 4898, codexAuth: 'cli' });
  const host = { host: '127.0.0.1:4898' };
  try {
    const discovery = await app.inject({ url: '/api/register', headers: host });
    assert.equal(discovery.statusCode, 200);
    assert.equal(discovery.json().billing, false);
    assert.equal((await app.inject({ method: 'POST', url: '/api/register', headers: host, payload: { name: 'test-agent' } })).statusCode, 401);
    const home = await app.inject({ url: '/builder', headers: host });
    const session = { ...host, cookie: String(home.headers['set-cookie']).split(';')[0] };
    const boot = (await app.inject({ url: '/api/bootstrap', headers: session })).json();
    const registration = await app.inject({ method: 'POST', url: '/api/register', headers: { ...session, 'x-xentropy-csrf': boot.csrf }, payload: { name: 'test-agent' } });
    assert.equal(registration.statusCode, 201);
    const { id, token } = registration.json();
    assert.ok(token.startsWith('xen_'));
    const stored = await readFile(join(directory, 'agents.json'), 'utf8');
    assert.ok(!stored.includes(token));
    const agent = { ...host, authorization: `Bearer ${token}` };
    assert.equal((await app.inject({ url: '/api/agents/me', headers: agent })).json().name, 'test-agent');
    assert.equal((await app.inject({ url: '/api/auth', headers: agent })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/components', headers: { ...agent, origin: 'https://attacker.invalid' } })).statusCode, 403);
    const library = await templateLibrary();
    const workspace = { format: 'xentropy-workspace', version: 1, components: library.components, workflow: library.workflows[1].workflow };
    const imported = await app.inject({ method: 'POST', url: '/api/workspaces/import', headers: agent, payload: workspace });
    assert.equal(imported.statusCode, 200, imported.body);
    const invalid = structuredClone(workspace);
    invalid.components[0].definition.operation.inputSchema = { type: 'not-a-type' };
    const rejected = await app.inject({ method: 'POST', url: '/api/workspaces/import', headers: agent, payload: invalid });
    assert.equal(rejected.statusCode, 400);
    const exported = (await app.inject({ url: '/api/workspaces/export', headers: agent })).json();
    assert.deepEqual(exported.workflow, workspace.workflow);
    assert.equal(exported.components.length, 9);
    const persisted = JSON.parse(await readFile(join(directory, 'workflow.json'), 'utf8'));
    assert.deepEqual(persisted, workspace.workflow);
    assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${id}/revoke`, headers: agent })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: `/api/agents/${id}/revoke`, headers: { ...session, 'x-xentropy-csrf': boot.csrf } })).statusCode, 200);
    assert.equal((await app.inject({ url: '/api/components', headers: agent })).statusCode, 401);
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('concurrent registration and revocation preserve every accepted registry change', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-registry-test-'));
  try {
    const registry = new AgentRegistry(directory); await registry.init();
    const [first, second] = await Promise.all([registry.register('first-agent'), registry.register('second-agent')]);
    assert.equal(registry.list().length, 2);
    const duplicate = await Promise.allSettled([registry.register('same-agent'), registry.register('same-agent')]);
    assert.equal(duplicate.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(duplicate.filter(result => result.status === 'rejected').length, 1);
    const [third] = await Promise.all([registry.register('third-agent'), registry.revoke(first.id)]);
    const reopened = new AgentRegistry(directory); await reopened.init();
    assert.equal(reopened.authenticate(`Bearer ${first.token}`), undefined);
    assert.equal(reopened.authenticate(`Bearer ${second.token}`)?.id, second.id);
    assert.equal(reopened.authenticate(`Bearer ${third.token}`)?.id, third.id);
    assert.equal(reopened.list().length, 4);
    assert.equal(reopened.authenticate('Bearer xen_short'), undefined);
    assert.ok(!JSON.stringify(reopened.list()).includes('tokenHash'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('malformed persisted token hashes fail closed during registry initialization', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-registry-corrupt-'));
  try {
    await writeFile(join(directory, 'agents.json'), JSON.stringify([{ id: 'agent', name: 'test-agent', createdAt: new Date().toISOString(), tokenHash: 'truncated' }]));
    await assert.rejects(new AgentRegistry(directory).init(), /Stored agent registry is invalid/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('workspace import restores the previous catalog when workflow persistence fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-import-rollback-'));
  try {
    const library = await templateLibrary();
    const catalog = new Catalog(join(directory, 'components')); await catalog.init();
    const original = await catalog.save(library.components[0]);
    // A directory at the workflow destination makes the atomic file rename fail.
    await mkdir(join(directory, 'workflow.json'));
    const bundle: WorkspaceBundle = { format: 'xentropy-workspace', version: 1, components: library.components, workflow: library.workflows[1].workflow };
    await assert.rejects(importWorkspace(directory, bundle));
    assert.deepEqual(await catalog.ids(), [original.definition.id]);
    assert.deepEqual(await catalog.get(original.definition.id), original);
    assert.equal((await readdir(directory)).some(name => name.startsWith('.workspace-')), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('workspace import retains its original backup if rollback cannot remove the new catalog', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-import-recovery-'));
  const originalRemove = fs.rm;
  try {
    const library = await templateLibrary();
    const catalog = new Catalog(join(directory, 'components')); await catalog.init();
    const original = await catalog.save(library.components[0]);
    await mkdir(join(directory, 'workflow.json'));
    t.mock.method(fs, 'rm', async (...args: Parameters<typeof fs.rm>) => {
      if (args[0] === catalog.directory) throw new Error('Injected rollback removal failure');
      return originalRemove(...args);
    });
    syncBuiltinESMExports();
    const bundle: WorkspaceBundle = { format: 'xentropy-workspace', version: 1, components: library.components, workflow: library.workflows[1].workflow };
    await assert.rejects(importWorkspace(directory, bundle), /Injected rollback removal failure/);
    const stages = (await readdir(directory)).filter(name => name.startsWith('.workspace-'));
    assert.equal(stages.length, 1, 'The only backup must survive an unsuccessful rollback');
    const recovered = new Catalog(join(directory, stages[0], 'previous-components'));
    assert.deepEqual(await recovered.get(original.definition.id), original);
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    await originalRemove(directory, { recursive: true, force: true });
  }
});
