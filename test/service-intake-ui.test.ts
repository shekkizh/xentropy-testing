import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';

// Exercise the shipped intake code without browser startup or a duplicate implementation.
function intake(overrides: Record<string, unknown> = {}) {
  const elements = new Map<string, any>();
  const element = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, { value: '', textContent: '', hidden: false, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, replaceChildren() {}, append() {}, add() {}, click() {}, setAttribute() {} });
    return elements.get(selector);
  };
  const context = vm.createContext({
    document: { querySelector: element, createElement: () => ({ setAttribute() {}, append() {} }), addEventListener() {} },
    localStorage: { setItem() {} }, TextEncoder, TextDecoder, Uint8Array, structuredClone, btoa, atob, Option: class {}, URL, AbortSignal, crypto: {randomUUID}, setTimeout: () => 1, clearTimeout() {}, ...overrides,
  });
  const source = readFileSync(new URL('../web/services.js', import.meta.url), 'utf8');
  const startup = /initialize\(\)\.catch\(error => message\(error\.message, true\)\);\s*$/;
  assert.match(source, startup, 'Update the test harness if browser startup changes.');
  vm.runInContext(source.replace(startup, '') + '\nglobalThis.intake = {normalizeSpec, addFiles, state, specification, captureDroppedItems, readDroppedFiles, wireDropZone, remoteOrigin, remotePath, apiRequest, connectHosted, disconnectHosted, executeWorkspace, responseRecord, localIntake, pathDrop};', context);
  return { ...context.intake, element };
}
const spec = (files: unknown[]) => ({ name: 'Native service', instructions: 'Preserve its native protocol.', files });
const encoded = (path: string, content = '') => ({ path, content, encoding: 'base64' });
const file = (path: string, content: number[]) => ({ name: path.split('/').at(-1), webkitRelativePath: path, size: content.length, arrayBuffer: async () => Uint8Array.from(content).buffer });

test('browser intake accepts canonical files through 8 MiB without regex stack overflow', () => {
  const { normalizeSpec } = intake();
  for (const length of [4 * 1024 * 1024 + 1, 8 * 1024 * 1024]) {
    const content = Buffer.alloc(length, 0xfb).toString('base64');
    assert.equal(normalizeSpec(spec([encoded('native.cbor', content)])).files[0].content, content);
  }
  for (const malformed of ['A', 'AAAA=', 'AA=A', 'AB==', 'a===', 'AA\n=', '____']) {
    assert.throws(() => normalizeSpec(spec([encoded('native.cbor', malformed)])), /invalid/);
  }
});

test('browser intake enforces aggregate byte and file-count limits', () => {
  const { normalizeSpec } = intake();
  assert.equal(normalizeSpec(spec(Array.from({ length: 500 }, (_, index) => encoded(`files/${index}`)))).files.length, 500);
  assert.throws(() => normalizeSpec(spec(Array.from({ length: 501 }, (_, index) => encoded(`files/${index}`)))), /limit/);
  assert.throws(() => normalizeSpec(spec([
    encoded('first', Buffer.alloc(8 * 1024 * 1024).toString('base64')), encoded('one-more-byte', 'AA=='),
  ])), /8 MiB/);
});

test('browser import retains BOM bytes, executable metadata, and a custom command', () => {
  const { normalizeSpec, state, specification, element } = intake();
  const normalized = normalizeSpec({ ...spec([{ path: 'run.sh', content: '\ufeffecho native', encoding: 'utf8', executable: true }]), command: ['node', 'src/service.js'] });
  assert.equal(Buffer.from(normalized.files[0].content, 'base64').toString('hex'), Buffer.from('\ufeffecho native').toString('hex'));
  assert.equal(normalized.files[0].executable, true);
  state.files = normalized.files; state.command = normalized.command;
  element('#workspace-name').value = normalized.name; element('#workspace-instructions').value = normalized.instructions;
  assert.deepEqual(JSON.parse(JSON.stringify(specification())), JSON.parse(JSON.stringify(normalized)));
  assert.equal(normalizeSpec(spec([{ path: 'data', content: '', executable: false }])).files[0].executable, false);
  assert.throws(() => normalizeSpec(spec([{ path: 'run.sh', content: '', executable: 'true' }])), /invalid/);
});

test('browser intake rejects traversal, overlapping paths, and Unicode/case collisions', () => {
  const { normalizeSpec } = intake();
  for (const paths of [['../escape'], ['C:/escape'], ['.GIT/config'], ['.CODEX/config'], ['bad\0name'], ['A', 'a'], ['A', 'a/b'], ['Dir/one', 'dir/two'], ['Cafe\u0301/x', 'Café/y']]) {
    assert.throws(() => normalizeSpec(spec(paths.map(path => encoded(path)))));
  }
});

test('folder intake retains nested paths and native bytes, omits credentials, and rejects duplicates atomically', async () => {
  const { addFiles, state, element } = intake();
  await addFiles([file('service/run.sh', [115, 104]), file('service/test/native.cbor', [0, 255, 128]), file('service/.env', [120]), file('service/.git/config', [120]), file('service/node_modules/package/index.js', [120])]);
  assert.deepEqual(Array.from(state.files, (entry: any) => entry.path), ['run.sh', 'test/native.cbor']);
  assert.equal(state.files[1].content, 'AP+A');
  assert.match(element('#message').textContent, /Skipped 3/);
  await assert.rejects(() => addFiles([file('other/new.txt', [1]), file('other/RUN.SH', [2])]), /Duplicate/);
  assert.equal(state.files.length, 2, 'An invalid selection must not partially add files.');
});


function droppedFile(name: string, content: number[]) {
  return { name, isFile: true, isDirectory: false, file: (resolve: (value: unknown) => void) => resolve({ ...file(name, content), webkitRelativePath: '' }) };
}
function directory(name: string, batches: unknown[][], visited?: () => void) {
  return { name, isDirectory: true, isFile: false, createReader() { let index = 0; return { readEntries(resolve: (value: unknown[]) => void) { visited?.(); resolve(batches[index++] ?? []); } }; } };
}
function dropEvent(items: unknown[]) {
  return { dataTransfer: { types: ['Files'], items }, preventDefault() {}, stopPropagation() {} };
}

test('a recursive folder drop consumes every directory batch and preserves native nested files', async () => {
  const { wireDropZone, element, state } = intake();
  let rootReads = 0, nestedReads = 0;
  const fixtures = directory('fixtures', [[droppedFile('request.cbor', [0, 255, 128])], [droppedFile('reply.cbor', [161, 97, 120, 1])]], () => nestedReads++);
  const omitted = { name: 'node_modules', isDirectory: true, createReader() { throw new Error('Excluded directories must not be traversed.'); } };
  const root = directory('service', [[droppedFile('run.sh', [115, 104])], [fixtures, omitted]], () => rootReads++);
  wireDropZone();
  await element('#context-dropzone').ondrop(dropEvent([{ kind: 'file', webkitGetAsEntry: () => root }]));
  assert.deepEqual(Array.from(state.files, (entry: any) => entry.path), ['run.sh', 'fixtures/request.cbor', 'fixtures/reply.cbor']);
  assert.equal(state.files[1].content, 'AP+A');
  assert.equal(rootReads, 3); assert.equal(nestedReads, 3);
  assert.match(element('#message').textContent, /1 folder/);
});

test('dropped directory collisions and oversized files keep the whole prior draft intact', async () => {
  const { wireDropZone, element, state, addFiles } = intake();
  await addFiles([{...file('original.cbor', [0, 255]), webkitRelativePath: ''}]);
  const before = JSON.stringify(state.files);
  wireDropZone();
  const conflicting = directory('service', [[droppedFile('A', [1]), droppedFile('a', [2])]]);
  await element('#context-dropzone').ondrop(dropEvent([{ kind: 'file', getAsEntry: () => conflicting }]));
  assert.equal(JSON.stringify(state.files), before); assert.match(element('#message').textContent, /Duplicate/);
  const oversized = { kind: 'file', getAsFile: () => ({ name: 'huge.bin', size: 8 * 1024 * 1024 + 1, arrayBuffer() { throw new Error('Oversized files must not be loaded.'); } }) };
  await element('#context-dropzone').ondrop(dropEvent([oversized]));
  assert.equal(JSON.stringify(state.files), before); assert.match(element('#message').textContent, /8 MiB/);
});

test('drop handle fallback captures handles before awaiting and reads nested directory values', async () => {
  const { captureDroppedItems, readDroppedFiles, addFiles, state } = intake();
  let inDropTick = true, captures = 0;
  const handleFile = { kind: 'file', name: 'fixture.cbor', getFile: async () => ({ ...file('fixture.cbor', [161, 0, 1]), webkitRelativePath: '' }) };
  const root = { kind: 'directory', name: 'service', async *values() { yield { kind: 'directory', name: 'fixtures', async *values() { yield handleFile; } }; } };
  const item = { kind: 'file', getAsFileSystemHandle() { assert.equal(inDropTick, true); captures++; return Promise.resolve(root); } };
  const captured = captureDroppedItems({ items: [item] }); inDropTick = false;
  assert.equal(captures, 1);
  const result = await readDroppedFiles(captured); await addFiles(result.files, result.omitted);
  assert.equal(state.files[0].path, 'fixtures/fixture.cbor'); assert.equal(state.files[0].content, 'oQAB');
});

test('plain file drops use the same byte-preserving intake and the zone activates a file picker', async () => {
  const { wireDropZone, element, state } = intake();
  let opened = 0; element('#context-files').click = () => opened++;
  wireDropZone(); element('#context-dropzone').onclick(); assert.equal(opened, 1);
  await element('#context-dropzone').ondrop(dropEvent([{ kind: 'file', getAsFile: () => ({ ...file('native.cbor', [0, 128, 255]), webkitRelativePath: '' }) }]));
  assert.equal(state.files[0].path, 'native.cbor'); assert.equal(state.files[0].content, 'AID/');
});

test('a dropped File remains readable when the optional filesystem handle is unavailable', async () => {
  for (const handle of [() => Promise.resolve(null), () => Promise.reject(new Error('Unavailable'))]) {
    const { wireDropZone, element, state } = intake(); let inDropTick = true;
    wireDropZone();
    const pending = element('#context-dropzone').ondrop(dropEvent([{kind: 'file', webkitGetAsEntry: () => null, getAsFileSystemHandle: handle, getAsFile() {
      assert.equal(inDropTick, true); return {...file('native.cbor', [0, 128, 255]), webkitRelativePath: ''};
    }}]));
    inDropTick = false; await pending;
    assert.equal(state.files[0].path, 'native.cbor'); assert.equal(state.files[0].content, 'AID/');
  }
});


const remoteRecord = (state = 'draft') => ({id: 'remote-1', name: 'Native service', instructions: 'Test CBOR.', command: ['sh', 'run.sh'], state, output: ''});
const remoteCapabilities = {models: ['approved-model'], serviceWorkspaces: {available: true, prepareAvailable: true, execution: 'bounded-native-workflow', seconds: 240}};
const response = (value: unknown, status = 200) => ({ok: status >= 200 && status < 300, status, json: async () => value});

test('hosted connection uses only the selected origin, memory credential, fixed paths, and its own record IDs', async () => {
  const calls: {url: string; options: any}[] = [], stored: string[] = [];
  const subject = intake({fetch: async (url: string, options: any) => {calls.push({url, options}); return response(url.endsWith('/capabilities') ? remoteCapabilities : [remoteRecord()]);}, localStorage: {setItem: (_key: string, value: string) => stored.push(value)}});
  subject.state.records = [{...remoteRecord(), id: 'local-only'}]; subject.state.selected = 'local-only';
  subject.state.runtime = {csrf: 'local-csrf'}; subject.element('#model').value = 'local-model';
  await subject.connectHosted('https://runtime.example.com/', 'xent_s_test');
  assert.equal(subject.state.selected, 'remote-1'); assert.equal(subject.state.records.some((item: any) => item.id === 'local-only'), false);
  assert.equal(subject.element('#model').value, 'approved-model');
  for (const call of calls) {
    assert.ok(call.url.startsWith('https://runtime.example.com/v1/'));
    assert.equal(call.options.credentials, 'omit'); assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.headers.authorization, 'Bearer xent_s_test'); assert.equal(call.options.headers['x-xentropy-csrf'], undefined);
  }
  await subject.addFiles([{...file('native.cbor', [0, 255]), webkitRelativePath: ''}]);
  assert.ok(stored.length); assert.ok(stored.every(value => !value.includes('xent_s_test') && !value.includes('local-csrf')));
  subject.state.runtime = null; await subject.disconnectHosted();
  assert.equal(subject.state.remote, null); assert.equal(subject.state.selected, null); assert.equal(subject.state.records.length, 0);
});

test('hosted connection rejects unsafe origins and capability/auth failures without changing local selection', async () => {
  const {remoteOrigin, remotePath} = intake();
  for (const origin of ['http://remote.example', 'http://[::1]:4318', 'https://user:pass@runtime.example', 'https://runtime.example/base', 'https://runtime.example?token=x', 'https://runtime.example/#x', 'file:///tmp/a']) assert.throws(() => remoteOrigin(origin));
  assert.equal(remoteOrigin('http://127.0.0.1:4318'), 'http://127.0.0.1:4318');
  for (const path of ['/models', '//other.example', '/service-workspaces/../accounts', '/service-workspaces/id?token=x']) assert.throws(() => remotePath(path));
  for (const failure of [response({serviceWorkspaces: {available: false}}), response({error: 'bad xent_s_test'}, 401)]) {
    const subject = intake({fetch: async () => failure}); subject.state.selected = 'local-only';
    await assert.rejects(() => subject.connectHosted('https://runtime.example', 'xent_s_test'), error => !String(error).includes('xent_s_test'));
    assert.equal(subject.state.selected, 'local-only'); assert.equal(subject.state.remote, null);
  }
});

test('hosted execution normalizes synchronous envelopes and recovers an uncertain request with the same idempotency key', async () => {
  const keys: string[] = []; let runs = 0;
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    if (url.endsWith('/run')) {
      keys.push(options.headers['idempotency-key']); runs++;
      if (runs === 1) throw new Error('Disconnected');
      return response({callId: 'call-1', replayed: runs === 2, record: {...remoteRecord('passed'), output: 'CBOR tests passed'}, spec: {...spec([{path: 'fixture.cbor', content: 'AP+A', encoding: 'base64'}]), command: ['sh', 'run.sh']}, hosting: {cleanup: 'stopped'}});
    }
    throw new Error('Unexpected request');
  }});
  await subject.connectHosted('https://runtime.example', 'xent_s_test');
  await subject.executeWorkspace('run');
  assert.equal(subject.state.attempt.ambiguous, true); assert.match(subject.element('#message').textContent, /Recover last request/);
  await subject.executeWorkspace('run', true);
  assert.equal(keys[0], keys[1]); assert.equal(subject.state.attempt, null); assert.equal(subject.state.records[0].state, 'passed');
  assert.equal(subject.state.exported.files[0].content, 'AP+A'); assert.match(subject.element('#record-hosting').textContent, /Replayed result/);
  await subject.executeWorkspace('run'); assert.notEqual(keys[2], keys[1], 'An intentional new run needs a fresh admission key.');
});


test('a hosted request remains cancellable while its synchronous response is pending', async () => {
  let finish: (value: unknown) => void = () => {};
  const pending = new Promise(resolve => {finish = resolve;});
  const subject = intake({fetch: async (url: string) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    return pending;
  }});
  await subject.connectHosted('https://runtime.example', 'xent_s_test');
  const operation = subject.executeWorkspace('run');
  assert.ok(subject.state.operation); assert.equal(subject.element('#cancel-workspace').disabled, false);
  assert.equal(subject.element('#disconnect-hosted').disabled, true);
  finish(response({record: remoteRecord('cancelled'), spec: spec([]), hosting: {cleanup: 'stopped'}}));
  await operation; assert.equal(subject.state.operation, null); assert.equal(subject.state.records[0].state, 'cancelled');
});

test('quota rejection restores the last known record and does not schedule an automatic new run', async () => {
  let posts = 0;
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    if (options.method === 'POST') {posts++; return response({error: 'Daily admission limit reached.'}, 429);}
    throw new Error('Status connection lost');
  }});
  await subject.connectHosted('https://runtime.example', 'xent_s_test'); await subject.executeWorkspace('run');
  assert.equal(posts, 1); assert.equal(subject.state.records[0].state, 'ready'); assert.equal(subject.state.attempt, null);
  assert.match(subject.element('#message').textContent, /Daily admission limit/);
});


test('run-only hosted runtimes explain local preparation and disable unavailable model actions', async () => {
  const subject = intake({fetch: async (url: string) => response(url.endsWith('/capabilities') ? {...remoteCapabilities, serviceWorkspaces: {...remoteCapabilities.serviceWorkspaces, prepareAvailable: false}} : [remoteRecord()])});
  await subject.connectHosted('https://runtime.example', 'xent_s_test');
  assert.equal(subject.element('#prepare-workspace').disabled, true); assert.equal(subject.element('#model').disabled, true);
  assert.equal(subject.element('#run-workspace').disabled, false);
  assert.match(subject.element('#account-help').textContent, /Hosted preparation is disabled/);
  assert.match(subject.element('#account-help').textContent, /prepare locally and explicitly select.*files for upload/);
});


test('local browser intake saves only paths and never reads dropped file bytes', async () => {
  const api = intake(); api.state.runtime = { csrf: 'test' };
  api.element('#workspace-name').value = 'Local'; api.element('#workspace-instructions').value = 'Read original files';
  api.element('#local-directory').value = '/work/project'; api.element('#local-paths').value = '/context/spec.pdf\n/context/large.bin';
  let read = false;
  await assert.rejects(api.addFiles([{name:'source.txt', size:1, arrayBuffer:async()=>{read=true; return new ArrayBuffer(1);}}]), /path references only/);
  assert.equal(read, false);
  const local = api.specification(); assert.equal(local.directory, '/work/project'); assert.equal('files' in local, false);
  api.pathDrop({preventDefault(){},stopPropagation(){},currentTarget:{id:'local-paths'}, dataTransfer:{getData:()=>''}});
  assert.match(api.element('#message').textContent, /hides the original file path/);
  api.pathDrop({preventDefault(){},stopPropagation(){},currentTarget:{id:'local-paths'}, dataTransfer:{getData:(type:string)=>type==='text/uri-list'?'file:///context/another%20file.docx':''}});
  assert.match(api.element('#local-paths').value, /another file.docx/);
  api.state.remote = { origin: 'https://runtime.example' };
  const remote = api.specification(); assert.equal('directory' in remote, false); assert.equal('paths' in remote, false);
});

test('remote folder intake preserves arbitrary file extensions', async () => {
  const api = intake();
  const names = ['slides.key','certificate.pem','spec.pdf','photo.png','archive.zip','fixture.custom'];
  await api.addFiles(names.map(name=>file(`folder/${name}`, [0,255,128])));
  assert.deepEqual(Array.from(api.state.files, (entry:any)=>entry.path), names);
  for (const entry of api.state.files) assert.equal(entry.content, 'AP+A');
});
