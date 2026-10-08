import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ServiceWorkspaceManager, normalizeWorkspaceLogs, scrubWorkspaceOutput, serviceProcessEnvironment, SERVICE_FILE_LIMIT, type ServiceRecord, type ServiceWorkspaceSpec } from '../src/platform/service-workspaces.js';
import { CodexWorkspaceAgent } from '../src/platform/service-agent.js';

async function manager(options?: ConstructorParameters<typeof ServiceWorkspaceManager>[1]) {
  const root = await mkdtemp(join(tmpdir(), 'xentropy-service-test-'));
  const instance = new ServiceWorkspaceManager(root, options);
  await instance.init();
  return { root, instance, async close() { await instance.close(); await rm(root, { recursive: true, force: true }); } };
}
const spec = (extra: Partial<ServiceWorkspaceSpec> = {}): ServiceWorkspaceSpec => ({ name: 'Native service', instructions: 'Use the supplied service and native client protocol.', files: [], ...extra });
async function until(instance: ServiceWorkspaceManager, id: string, predicate: (record: ServiceRecord) => boolean, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const record = await instance.get(id);
    if (predicate(record)) return record;
    await delay(20);
  }
  assert.fail(`Workspace did not reach the expected state: ${JSON.stringify(await instance.get(id))}`);
}
const finished = (record: ServiceRecord) => !['running', 'preparing'].includes(record.state);

test('run logs retain timestamped stdout/stderr, reset between attempts, and identify truncated output', async () => {
  const context = await manager({ maxOutputBytes: 1024 });
  try {
    const record = await context.instance.create(spec({ command: [process.execPath, '-e', "console.log('checked output'); console.error('dependency warning'); setTimeout(() => {}, 30)"] }));
    await context.instance.start(record.id);
    const first = await until(context.instance, record.id, finished);
    assert.equal(first.state, 'passed'); assert.equal(first.outputTruncated, false);
    assert.ok(first.logs?.some(log => log.stream === 'stdout' && log.text.includes('checked output')));
    assert.ok(first.logs?.some(log => log.stream === 'stderr' && log.text.includes('dependency warning')));
    for (const log of first.logs!) assert.ok(Date.parse(log.at) >= Date.parse(first.startedAt!) && Date.parse(log.at) <= Date.parse(first.finishedAt!));
    await context.instance.start(record.id);
    const second = await until(context.instance, record.id, finished);
    assert.equal(second.logs?.filter(log => log.text.includes('checked output')).length, 1, 'Each run begins with fresh log evidence.');
    const loud = await context.instance.create(spec({ command: [process.execPath, '-e', "process.stdout.write('€'.repeat(20000))"] }));
    await context.instance.start(loud.id);
    const truncated = await until(context.instance, loud.id, finished);
    assert.equal(truncated.outputTruncated, true);
    assert.ok(Buffer.byteLength(truncated.output) <= 1024); assert.equal(truncated.output.includes('\uFFFD'), false);
    assert.ok(truncated.logs!.reduce((size, log) => size + Buffer.byteLength(log.text), 0) <= 1024);
    assert.ok(truncated.logs!.length <= 256); assert.ok(truncated.logs!.every(log => !log.text.includes('\uFFFD')));
  } finally { await context.close(); }
});

test('structured log validation rejects oversized or invalid metadata and removes unknown fields', () => {
  const at = '2026-10-08T00:00:00Z';
  assert.deepEqual(normalizeWorkspaceLogs([{ at, stream: 'stdout', text: 'operator-secret', privateField: 'never-forward' }], text => text.replaceAll('operator-secret', '[redacted]')),
    [{ at, stream: 'stdout', text: '[redacted]' }]);
  for (const value of [{}, [{at,stream:'invalid',text:'data'}], [{at:'invalid',stream:'stdout',text:'data'}], [{at,stream:'stdout',text:'x'.repeat(65537)}], Array.from({length:257},()=>({at,stream:'stdout',text:''}))]) {
    assert.throws(() => normalizeWorkspaceLogs(value), /Invalid workspace stream logs/);
  }
});
test('near-limit logs remain bounded and unchanged through repeated redaction validation', () => {
  const at = '2026-10-08T00:00:00Z', secret = 'abcdefghijklmnopqrst';
  const original = [...secret].map(text => ({ at, stream: 'stdout' as const, text }));
  original.push({ at, stream: 'stdout', text: 'x'.repeat(64 * 1024 - secret.length) });
  assert.equal(original.reduce((size, log) => size + Buffer.byteLength(log.text), 0), 64 * 1024);
  const scrub = (text: string) => text.replaceAll(secret, '[redacted]');
  const once = normalizeWorkspaceLogs(original, scrub, [secret]);
  assert.equal(once.length, original.length);
  assert.ok(once.every((log, index) => log.at === original[index].at && log.stream === original[index].stream && log.text === '[redacted]'));
  assert.ok(once.reduce((size, log) => size + Buffer.byteLength(log.text), 0) <= 64 * 1024);
  assert.deepEqual(normalizeWorkspaceLogs(once, scrub, [secret]), once);
  assert.deepEqual(normalizeWorkspaceLogs(normalizeWorkspaceLogs(once)), once);
  const unicode = [{ at, stream: 'stderr' as const, text: 'é'.repeat(32768) }];
  const expanded = normalizeWorkspaceLogs(unicode, text => text.replaceAll('é', '[redacted]'));
  assert.deepEqual(expanded, [{ at, stream: 'stderr', text: '[redacted]' }]);
  assert.deepEqual(normalizeWorkspaceLogs(expanded), expanded);
});
test('combined-output redaction merges original spans without reprocessing markers or exceeding the output limit', () => {
  const at = '2026-10-08T00:00:00Z', secret = 'read-credentials';
  const chunks = [...secret].map(text => ({ at, stream: 'stdout' as const, text }));
  const scrub = (text: string) => text.replaceAll(secret, '[redacted]');
  const normalized = normalizeWorkspaceLogs(chunks, scrub, [secret]);
  assert.equal(scrubWorkspaceOutput(`[redacted]:${secret}`, chunks, normalized, scrub), '[redacted]:[redacted]');
  const overlaps = ['abc', 'bcab'].map(text => ({ at, stream: 'stdout' as const, text }));
  assert.equal(scrubWorkspaceOutput('abcabc', overlaps, overlaps.map(log => ({ ...log, text: '[redacted]' })), text => text), '[redacted]');
  for (const [text, output] of [['q', 'q '.repeat(32768)], ['é', 'é '.repeat(21845)]]) {
    const original = [{ at, stream: 'stdout' as const, text }];
    const result = scrubWorkspaceOutput(output, original, [{ ...original[0], text: '[redacted]' }], value => value);
    assert.equal(result, '[redacted]'); assert.ok(Buffer.byteLength(result) <= 64 * 1024);
  }
  assert.equal(scrubWorkspaceOutput('q'.repeat(65536), undefined, undefined, text => text.replaceAll('q', '[redacted]')), '[redacted]');
  assert.equal(scrubWorkspaceOutput('plain\0[redacted] output', undefined, undefined, text => text), 'plain\0[redacted] output');
});
async function processGone(pid: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return; throw error; }
    await delay(20);
  }
  assert.fail(`Service subprocess ${pid} survived cleanup`);
}

const nativeServer = `
import { createServer } from 'node:http';
const server = createServer(async (request, response) => {
  const chunks = []; for await (const chunk of request) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  if (request.url === '/rpc' && request.method === 'POST') {
    // The test service's native RPC message is CBOR {n: <one-byte uint>}.
    if (request.headers['content-type'] !== 'application/cbor' || !bytes.subarray(0, 4).equals(Buffer.from([0xa1, 0x61, 0x6e, 0x18]))) { response.writeHead(400); response.end(); return; }
    const reply = Buffer.from(bytes); reply[4] += 1;
    response.writeHead(200, {'content-type': 'application/cbor'}); response.end(reply); return;
  }
  response.writeHead(201, {'content-type': 'text/plain', 'x-native-header': request.headers['x-client-header']});
  response.end(request.method + ' ' + request.url + '\\n' + bytes.toString());
});
server.listen(0, '127.0.0.1', () => console.log('ADDRESS=http://127.0.0.1:' + server.address().port));
process.on('SIGTERM', () => server.close());
`;

test('materialized sandbox services accept non-POST REST and native CBOR RPC without component schemas', async () => {
  const context = await manager();
  try {
    const record = await context.instance.create(spec({ command: [process.execPath, 'server.mjs'], files: [
      { path: 'spec.md', content: 'Serve REST text and RPC CBOR without adapting application payloads to JSON.' },
      { path: 'server.mjs', content: nativeServer }
    ] }));
    assert.equal(record.state, 'draft');
    await context.instance.start(record.id);
    const running = await until(context.instance, record.id, value => value.output.includes('ADDRESS='));
    const address = /ADDRESS=(\S+)/.exec(running.output)![1];
    const rest = await fetch(`${address}/resource/abc?revision=2`, { method: 'PUT', headers: { 'content-type': 'text/plain', 'x-client-header': 'native' }, body: '<xml>plain request</xml>' });
    assert.equal(rest.status, 201);
    assert.equal(rest.headers.get('x-native-header'), 'native');
    assert.equal(await rest.text(), 'PUT /resource/abc?revision=2\n<xml>plain request</xml>');
    const rpc = await fetch(`${address}/rpc`, { method: 'POST', headers: { 'content-type': 'application/cbor' }, body: Buffer.from([0xa1, 0x61, 0x6e, 0x18, 41]) });
    assert.equal(rpc.headers.get('content-type'), 'application/cbor');
    assert.deepEqual(Buffer.from(await rpc.arrayBuffer()), Buffer.from([0xa1, 0x61, 0x6e, 0x18, 42]));
    await assert.rejects(context.instance.export(record.id), /Stop this workspace/);
    assert.equal((await context.instance.cancel(record.id)).state, 'cancelled');
    await assert.rejects(fetch(address), /fetch failed/);
  } finally { await context.close(); }
});

test('instructions and real source files prepare without an output schema and generated artifacts can run', async () => {
  const context = await manager();
  try {
    const record = await context.instance.create(spec({ instructions: 'Create a counter using the supplied docs.', files: [{ path: 'context/behavior.md', content: 'Increment state in counter.txt on every run.' }] }));
    let preparationDirectory = '';
    const started = await context.instance.prepare(record.id, { async prepare(directory, instructions) {
      preparationDirectory = directory;
      assert.equal(await readFile(join(directory, 'context/behavior.md'), 'utf8'), 'Increment state in counter.txt on every run.');
      assert.match(instructions, /Configured launch command.*\["sh","run.sh"\]/s);
      await writeFile(join(directory, 'run.sh'), `exec '${process.execPath}' counter.cjs\n`);
      await writeFile(join(directory, 'counter.cjs'), `const fs = require('node:fs'); const value = fs.existsSync('counter.txt') ? Number(fs.readFileSync('counter.txt','utf8')) : 0; fs.writeFileSync('counter.txt', String(value+1)); console.log('counter='+(value+1));`);
      return 'Created a runnable counter from the behavior document.';
    } });
    assert.equal(started.state, 'preparing');
    assert.equal((await until(context.instance, record.id, finished)).state, 'ready');
    assert.ok(preparationDirectory.endsWith(record.id));
    await context.instance.start(record.id);
    assert.match((await until(context.instance, record.id, finished)).output, /counter=1/);
    await context.instance.start(record.id);
    const second = await until(context.instance, record.id, finished);
    assert.equal(second.state, 'passed'); assert.match(second.output, /counter=2/);
    const exported = await context.instance.export(record.id);
    assert.ok(exported.files.some(file => file.path === 'counter.cjs'));
    const counter = exported.files.find(file => file.path === 'counter.txt')!;
    assert.equal(Buffer.from(counter.content, counter.encoding === 'base64' ? 'base64' : 'utf8').toString(), '2');
    assert.ok(exported.files.every(file => !file.path.startsWith('records/') && !file.path.endsWith(`${record.id}.json`)));
  } finally { await context.close(); }
});

test('internal workspace snapshots preserve arbitrary bytes, UTF-8 BOM, empty files, and near-limit binary files', async () => {
  const context = await manager();
  try {
    const binary = Buffer.alloc(SERVICE_FILE_LIMIT - 100, 0xff);
    const expected = new Map([['fixture.bin', binary], ['bom.md', Buffer.from([0xef, 0xbb, 0xbf, 0x61])], ['empty', Buffer.alloc(0)], ['nul.bin', Buffer.from([0, 1, 2, 0])]]);
    const record = await context.instance.create(spec({ files: [...expected].map(([path, bytes]) => ({ path, content: bytes.toString('base64'), encoding: 'base64' })) }));
    const exported = await context.instance.export(record.id);
    for (const file of exported.files) assert.deepEqual(Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8'), expected.get(file.path));
    await assert.rejects(context.instance.create(spec({ files: [{ path: 'too-big', content: Buffer.alloc(SERVICE_FILE_LIMIT + 1).toString('base64'), encoding: 'base64' }] })), /8 MiB/);
    const zeroes = Buffer.alloc(SERVICE_FILE_LIMIT);
    const binaryRecord = await context.instance.create(spec({ files: [{ path: 'zeroes.bin', content: zeroes.toString('base64'), encoding: 'base64' }] }));
    const binaryExport = await context.instance.export(binaryRecord.id);
    assert.ok(Buffer.byteLength(JSON.stringify(binaryExport)) < 16 * 1024 * 1024);
    assert.equal(binaryExport.files[0].encoding, 'base64');
    assert.deepEqual(Buffer.from(binaryExport.files[0].content, 'base64'), zeroes);
  } finally { await context.close(); }
});


test('executable source files retain launch permissions through materialization and snapshots', async () => {
  const context = await manager();
  try {
    const record = await context.instance.create(spec({ command: ['./tests/e2e.sh'], files: [{ path: 'tests/e2e.sh', content: '#!/bin/sh\nprintf "direct native runner\\n"\n', executable: true }] }));
    await context.instance.start(record.id);
    const result = await until(context.instance, record.id, finished);
    assert.equal(result.state, 'passed'); assert.match(result.output, /direct native runner/);
    assert.equal((await context.instance.export(record.id)).files[0].executable, true);
  } finally { await context.close(); }
});

test('unsafe, ambiguous, and configuration paths are rejected before materialization', async () => {
  const context = await manager();
  try {
    for (const path of ['../escape', '/absolute', 'C:/absolute', 'a\\b', 'a//b', 'a/./b', '.codex/config.toml', '.git/hooks/pre-commit', 'a/../b', 'a\0b', '.GIT/config', '.Codex/config.toml']) {
      await assert.rejects(context.instance.create(spec({ files: [{ path, content: 'x' }] })), /relative file paths/);
    }
    for (const paths of [['a', 'a/b'], ['a/b', 'a'], ['same', 'same'], ['Foo/a', 'foo/a'], ['Foo/a', 'foo/b'], ['Foo', 'foo/a'], ['é.txt', 'e\u0301.txt']]) await assert.rejects(context.instance.create(spec({ files: paths.map(path => ({ path, content: '' })) })), /unique/);
    await assert.rejects(context.instance.create(spec({ files: [{ path: 'invalid', content: 'ABC', encoding: 'base64' }] })), /base64/);
    assert.deepEqual(await readdir(join(context.root, 'workspaces')), []);
    const record = await context.instance.create(spec());
    const directory = join(context.root, 'workspaces', record.id);
    for (const generated of ['.venv', 'venv', 'node_modules', '__pycache__', '.cache']) {
      await mkdir(join(directory, generated));
      await symlink('/tmp', join(directory, generated, 'dependency-link'));
    }
    assert.deepEqual((await context.instance.export(record.id)).files, []);
    await symlink('/tmp', join(directory, 'outside'));
    await assert.rejects(context.instance.export(record.id), /symbolic link/);
  } finally { await context.close(); }
});

test('cancel and timeout clean up nested subprocesses, including children ignoring SIGTERM', async () => {
  for (const action of ['cancel', 'timeout'] as const) {
    const context = await manager({ timeoutMs: action === 'timeout' ? 500 : 5000 });
    try {
      const childScript = "process.on('SIGTERM', () => {}); console.log('CHILD=' + process.pid); setInterval(() => {}, 1000);";
      const script = `const {spawn}=require('node:child_process'); spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], {stdio:['ignore','inherit','inherit']}); setInterval(() => {}, 1000);`;
      const record = await context.instance.create(spec({ command: [process.execPath, '-e', script] }));
      await context.instance.start(record.id);
      const running = await until(context.instance, record.id, value => value.output.includes('CHILD='));
      const pid = Number(/CHILD=(\d+)/.exec(running.output)![1]);
      if (action === 'cancel') await context.instance.cancel(record.id);
      const result = await until(context.instance, record.id, finished);
      assert.equal(result.state, action === 'cancel' ? 'cancelled' : 'failed');
      assert.match(result.error ?? '', action === 'cancel' ? /cancelled/ : /timed out/);
      await processGone(pid);
    } finally { await context.close(); }
  }
});

test('failed commands expose bounded logs and scrub platform/provider secrets', async () => {
  const context = await manager({ maxOutputBytes: 1024 });
  const secret = process.env.XENTROPY_WORKSPACE_TEST_SECRET;
  process.env.XENTROPY_WORKSPACE_TEST_SECRET = 'do-not-inherit';
  try {
    const script = "process.stdout.write('x'.repeat(20000)); console.log('secret=' + String(process.env.XENTROPY_WORKSPACE_TEST_SECRET)); console.error('native-error'); process.exit(7);";
    const record = await context.instance.create(spec({ command: [process.execPath, '-e', script] }));
    await context.instance.start(record.id);
    const result = await until(context.instance, record.id, finished);
    assert.equal(result.state, 'failed'); assert.match(result.error ?? '', /code 7/);
    assert.ok(Buffer.byteLength(result.output) <= 1024);
    assert.match(result.output, /secret=undefined/); assert.match(result.output, /native-error/);
    assert.equal(serviceProcessEnvironment({ PATH: '/bin', OPENAI_API_KEY: 'secret', XENTROPY_TOKEN: 'private' }).OPENAI_API_KEY, undefined);
  } finally { if (secret === undefined) delete process.env.XENTROPY_WORKSPACE_TEST_SECRET; else process.env.XENTROPY_WORKSPACE_TEST_SECRET = secret; await context.close(); }
});

test('interrupted persisted operations recover as failed and can be rerun', async () => {
  const context = await manager();
  try {
    const record = await context.instance.create(spec({ command: [process.execPath, '-e', 'console.log("recovered")'] }));
    await writeFile(join(context.root, 'records', `${record.id}.json`), JSON.stringify({ ...record, state: 'running', startedAt: new Date().toISOString() }));
    const recovered = new ServiceWorkspaceManager(context.root);
    await recovered.init();
    assert.equal((await recovered.get(record.id)).state, 'failed');
    assert.match((await recovered.get(record.id)).error ?? '', /platform stopped/);
    await recovered.start(record.id);
    assert.equal((await until(recovered, record.id, finished)).state, 'passed');
    await recovered.close();
  } finally { await context.close(); }
});

test('coding agent uses a fresh configuration home with usable coding tools and unstructured output', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xentropy-agent-auth-test-'));
  try {
    await writeFile(join(home, 'auth.json'), '{"login":"fixture"}');
    await writeFile(join(home, 'config.toml'), 'unrelated_host_integration = true');
    let temporary = '';
    const agent = new CodexWorkspaceAgent({ model: 'test-model', env: { CODEX_HOME: home }, useCliAuth: true }, options => {
      temporary = options.env!.CODEX_HOME;
      assert.notEqual(temporary, home);
      assert.equal(options.config?.project_doc_max_bytes, 0);
      assert.deepEqual((options.config?.features as Record<string, unknown>).shell_tool, true);
      assert.equal((options.config?.features as Record<string, unknown>).apply_patch_freeform, true);
      assert.equal((options.config?.features as Record<string, unknown>).plugins, false);
      return { startThread(threadOptions) {
        assert.equal(threadOptions.sandboxMode, 'workspace-write');
        assert.equal(threadOptions.networkAccessEnabled, true);
        assert.equal(threadOptions.workingDirectory, home);
        return { async run(prompt, turnOptions) {
          assert.equal(Object.hasOwn(turnOptions, 'outputSchema'), false);
          assert.match(prompt, /native interfaces/);
          assert.equal(await readFile(join(temporary, 'auth.json'), 'utf8'), '{"login":"fixture"}');
          await assert.rejects(readFile(join(temporary, 'config.toml')), /ENOENT/);
          return { finalResponse: 'Prepared. This is ordinary text, not JSON.' };
        } };
      } };
    });
    assert.equal(await agent.prepare(home, 'Serve CBOR.', new AbortController().signal), 'Prepared. This is ordinary text, not JSON.');
    await assert.rejects(readFile(join(temporary, 'auth.json')), /ENOENT/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('CLI login refresh persists authentication only and preserves concurrent login changes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'xentropy-auth-refresh-test-'));
  try {
    for (const concurrentLogin of [false, true]) {
      await writeFile(join(home, 'auth.json'), 'original-login');
      const agent = new CodexWorkspaceAgent({ env: { CODEX_HOME: home }, useCliAuth: true }, options => ({ startThread() { return { async run() {
        await writeFile(join(options.env!.CODEX_HOME, 'auth.json'), 'refreshed-login');
        await writeFile(join(options.env!.CODEX_HOME, 'config.toml'), 'must_not_copy = true');
        if (concurrentLogin) await writeFile(join(home, 'auth.json'), 'new-user-login');
        return { finalResponse: 'Prepared.' };
      } }; } }));
      await agent.prepare(home, 'Prepare native service.', new AbortController().signal);
      assert.equal(await readFile(join(home, 'auth.json'), 'utf8'), concurrentLogin ? 'new-user-login' : 'refreshed-login');
      await assert.rejects(readFile(join(home, 'config.toml')), /ENOENT/);
    }
    const tokenAgent = new CodexWorkspaceAgent({ env: { CODEX_HOME: home, XENTROPY_ACCESS_TOKEN: 'provider-token' }, useCliAuth: false, config: { model_provider: 'test-provider' } }, options => ({ startThread() { return { async run() {
      await assert.rejects(readFile(join(options.env!.CODEX_HOME, 'auth.json')), /ENOENT/);
      await writeFile(join(options.env!.CODEX_HOME, 'auth.json'), 'provider-specific');
      return { finalResponse: 'Prepared with token provider.' };
    } }; } }));
    await tokenAgent.prepare(home, 'Serve CBOR.', new AbortController().signal);
    assert.equal(await readFile(join(home, 'auth.json'), 'utf8'), 'new-user-login');
  } finally { await rm(home, { recursive: true, force: true }); }
});


test('runtime-controlled TLS transport settings reach native commands without inheriting provider credentials', async () => {
  const context = await manager({ runtimeEnvironment: { SSL_CERT_FILE: '/runtime/public-ca.pem', HTTPS_PROXY: 'http://127.0.0.1:9000' } });
  try {
    const record = await context.instance.create(spec({ command: [process.execPath, '-e', "console.log('ca='+process.env.SSL_CERT_FILE); console.log('proxy='+process.env.HTTPS_PROXY); console.log('provider='+String(process.env.OPENAI_API_KEY));"] }));
    await context.instance.start(record.id);
    const result = await until(context.instance, record.id, finished);
    assert.equal(result.state, 'passed');
    assert.match(result.output, /ca=\/runtime\/public-ca.pem/);
    assert.match(result.output, /proxy=http:\/\/127.0.0.1:9000/);
    assert.match(result.output, /provider=undefined/);
  } finally { await context.close(); }
});

test('materialized workspaces reject host paths and expose no local execution methods', async () => {
  const context = await manager();
  try {
    assert.equal('createLocal' in context.instance, false);
    assert.equal('exportLocal' in context.instance, false);
    for (const references of [{ directory: context.root }, { paths: [context.root] }, { local: { directory: context.root, paths: [] } }]) {
      await assert.rejects(context.instance.create({ ...spec(), ...references } as ServiceWorkspaceSpec), /not local path references/);
    }
    assert.deepEqual(await context.instance.list(), []);
    assert.deepEqual(await readdir(join(context.root, 'workspaces')), []);
    const record = await context.instance.create(spec());
    assert.equal(Object.hasOwn(record, 'local'), false);
    assert.equal(Object.hasOwn(JSON.parse(await readFile(join(context.root, 'records', `${record.id}.json`), 'utf8')), 'local'), false);
  } finally { await context.close(); }
});

test('persisted legacy path-reference records cannot load, prepare, or execute original files', async () => {
  const context = await manager();
  const source = await mkdtemp(join(tmpdir(), 'xentropy-retired-reference-'));
  const recovered = new ServiceWorkspaceManager(context.root);
  try {
    const record = await context.instance.create(spec());
    const marker = join(source, 'executed.txt');
    await writeFile(join(source, 'run.sh'), 'printf "should never run" > executed.txt\n');
    const legacy = { ...record, state: 'running', local: { directory: source, paths: [join(source, 'run.sh')] } };
    const metadata = join(context.root, 'records', `${record.id}.json`);
    await writeFile(metadata, JSON.stringify(legacy));
    await recovered.init();
    assert.deepEqual(await recovered.list(), []);
    await assert.rejects(recovered.get(record.id), /not found/);
    await assert.rejects(recovered.start(record.id), /not found/);
    await assert.rejects(recovered.prepare(record.id, { async prepare() { assert.fail('Retired records must not invoke an agent.'); } }), /not found/);
    await assert.rejects(readFile(marker), /ENOENT/);
    assert.deepEqual(JSON.parse(await readFile(metadata, 'utf8')), legacy);
    assert.equal(await readFile(join(source, 'run.sh'), 'utf8'), 'printf "should never run" > executed.txt\n');
  } finally { await recovered.close(); await context.close(); await rm(source, { recursive: true, force: true }); }
});
