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
    localStorage: { setItem() {} }, history: {replaceState() {}}, TextEncoder, TextDecoder, Uint8Array, structuredClone, btoa, atob, Option: class {}, URL, AbortSignal, AbortController, crypto: {randomUUID}, setTimeout: () => 1, clearTimeout() {}, ...overrides,
  });
  const source = readFileSync(new URL('../web/services.js', import.meta.url), 'utf8');
  const startup = /initialize\(\)\.catch\(error => message\(error\.message, true\)\);\s*$/;
  assert.match(source, startup, 'Update the test harness if browser startup changes.');
  vm.runInContext(source.replace(startup, '') + '\nglobalThis.intake = {normalizeSpec, addFiles, state, specification, captureDroppedItems, readDroppedFiles, wireDropZone, remoteOrigin, remotePath, apiRequest, connectHosted, disconnectHosted, executeWorkspace, responseRecord, inspectFiles, loadExample, saveDraft, autoConnectHosted, renderCredits, refreshSubscription, refreshRecords, resetHostedSession, sameClerkSession, renderConnection, consumeAuthIntent, openAuth, openRequestedAuth};', context);
  context.intake.state.serviceOrigin = 'https://runtime.example';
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

test('browser draft retains BOM bytes, executable metadata, and a custom command', () => {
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
const remoteCapabilities = {models: ['approved-model'], pricing: {kind: 'fixed-workspace-operation-credit', unit: 'micro-USD', prepareRates: [{model: 'approved-model', amountMicroUsd: 500000, rateVersion: 'a'.repeat(64)}], runRate: {amountMicroUsd: 100000, rateVersion: 'a'.repeat(64)}}, serviceWorkspaces: {available: true, prepareAvailable: true, execution: 'bounded-native-workflow', seconds: 240}};
const remoteSubscription = (usedMicroUsd = 0) => ({status: 'active', plan: {id: 'free', name: 'Free subscription', monthlyPriceUsd: 0, monthlyCreditMicroUsd: 5000000}, credits: {unit: 'micro-USD', includedMicroUsd: 5000000, usedMicroUsd, remainingMicroUsd: Math.max(0, 5000000 - usedMicroUsd), resetsAt: '2026-11-01T00:00:00.000Z', rollover: false}});
const response = (value: unknown, status = 200) => ({ok: status >= 200 && status < 300, status, json: async () => value});

test('hosted connection uses only the configured origin, memory credential, fixed paths, and its own record IDs', async () => {
  const calls: {url: string; options: any}[] = [], stored: string[] = [];
  const subject = intake({fetch: async (url: string, options: any) => {calls.push({url, options}); return response(url.endsWith('/capabilities') ? remoteCapabilities : url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord()]);}, localStorage: {setItem: (_key: string, value: string) => stored.push(value)}});
  subject.state.records = [{...remoteRecord(), id: 'local-only'}]; subject.state.selected = 'local-only';
  subject.state.serviceOrigin = 'https://runtime.example.com';
  await subject.connectHosted('xent_s_test');
  assert.equal(subject.state.selected, 'remote-1'); assert.equal(subject.state.records.some((item: any) => item.id === 'local-only'), false);
  assert.equal(subject.element('#model').value, 'approved-model');
  for (const call of calls) {
    assert.ok(call.url.startsWith('https://runtime.example.com/v1/'));
    assert.equal(call.options.credentials, 'omit'); assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.headers.authorization, 'Bearer xent_s_test'); assert.equal(call.options.headers['x-xentropy-csrf'], undefined);
  }
  await subject.addFiles([{...file('native.cbor', [0, 255]), webkitRelativePath: ''}]);
  assert.ok(stored.length); assert.ok(stored.every(value => !value.includes('xent_s_test') && !value.includes('local-csrf')));
  await subject.disconnectHosted();
  assert.equal(subject.state.remote, null); assert.equal(subject.state.selected, null); assert.equal(subject.state.records.length, 0);
});

test('hosted connection rejects unsafe origins and capability/auth failures without changing the current selection', async () => {
  const {remoteOrigin, remotePath} = intake();
  for (const origin of ['http://remote.example', 'https://user:pass@runtime.example', 'https://runtime.example/base', 'https://runtime.example?token=x', 'https://runtime.example/#x', 'file:///tmp/a']) assert.throws(() => remoteOrigin(origin));
  for (const origin of ['http://127.0.0.1:4318', 'http://[::1]:4318', 'http://localhost:4318']) assert.equal(remoteOrigin(origin), origin);
  for (const path of ['/models', '//other.example', '/service-workspaces/../accounts', '/service-workspaces/id?token=x']) assert.throws(() => remotePath(path));
  for (const failure of [response({serviceWorkspaces: {available: false}}), response({error: 'bad xent_s_test'}, 401)]) {
    const subject = intake({fetch: async () => failure}); subject.state.selected = 'local-only';
    await assert.rejects(() => subject.connectHosted('xent_s_test'), error => !String(error).includes('xent_s_test'));
    assert.equal(subject.state.selected, 'local-only'); assert.equal(subject.state.remote, null);
  }
});

test('hosted execution normalizes synchronous envelopes and recovers an uncertain request with the same idempotency key', async () => {
  const keys: string[] = []; let runs = 0;
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/subscription')) return response(remoteSubscription());
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    if (url.endsWith('/run')) {
      keys.push(options.headers['idempotency-key']); runs++;
      if (runs === 1) throw new Error('Disconnected');
      return response({callId: 'call-1', replayed: runs === 2, record: {...remoteRecord('passed'), output: 'CBOR tests passed'}, spec: {...spec([{path: 'fixture.cbor', content: 'AP+A', encoding: 'base64'}]), command: ['sh', 'run.sh']}, hosting: {cleanup: 'stopped'}});
    }
    throw new Error('Unexpected request');
  }});
  await subject.connectHosted('xent_s_test');
  await subject.executeWorkspace('run');
  assert.equal(subject.state.attempt.ambiguous, true); assert.match(subject.element('#message').textContent, /Recover last request/);
  await subject.executeWorkspace('run', true);
  assert.equal(keys[0], keys[1]); assert.equal(subject.state.attempt, null); assert.equal(subject.state.records[0].state, 'passed');
  assert.equal(subject.state.inspectedFiles[0].content, 'AP+A'); assert.match(subject.element('#record-hosting').textContent, /Replayed result/);
  await subject.executeWorkspace('run'); assert.notEqual(keys[2], keys[1], 'An intentional new run needs a fresh admission key.');
});


test('a hosted request remains cancellable while its synchronous response is pending', async () => {
  let finish: (value: unknown) => void = () => {};
  const pending = new Promise(resolve => {finish = resolve;});
  let admitted: () => void = () => {};
  const admission = new Promise<void>(resolve => {admitted = resolve;});
  const subject = intake({fetch: async (url: string) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/subscription')) return response(remoteSubscription());
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    admitted(); return pending;
  }});
  await subject.connectHosted('xent_s_test');
  const operation = subject.executeWorkspace('run');
  await admission;
  assert.ok(subject.state.operation); assert.equal(subject.element('#cancel-workspace').disabled, false);
  assert.equal(subject.element('#disconnect-hosted').disabled, true);
  finish(response({record: remoteRecord('cancelled'), spec: spec([]), hosting: {cleanup: 'stopped'}}));
  await operation; assert.equal(subject.state.operation, null); assert.equal(subject.state.records[0].state, 'cancelled');
});

test('quota rejection restores the last known record and does not schedule an automatic new run', async () => {
  let posts = 0;
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/subscription')) return response(remoteSubscription());
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    if (options.method === 'POST') {posts++; return response({error: 'Daily admission limit reached.'}, 429);}
    throw new Error('Status connection lost');
  }});
  await subject.connectHosted('xent_s_test'); await subject.executeWorkspace('run');
  assert.equal(posts, 1); assert.equal(subject.state.records[0].state, 'ready'); assert.equal(subject.state.attempt, null);
  assert.match(subject.element('#message').textContent, /Daily admission limit/);
});


test('run-only platforms explain unavailable preparation and disable model actions', async () => {
  const subject = intake({fetch: async (url: string) => response(url.endsWith('/capabilities') ? {...remoteCapabilities, serviceWorkspaces: {...remoteCapabilities.serviceWorkspaces, prepareAvailable: false}} : url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord()])});
  await subject.connectHosted('xent_s_test');
  assert.equal(subject.element('#prepare-workspace').disabled, true); assert.equal(subject.element('#model').disabled, true);
  assert.equal(subject.element('#run-workspace').disabled, false);
  assert.match(subject.element('#account-help').textContent, /Platform preparation is unavailable/);
  assert.match(subject.element('#account-help').textContent, /run uploaded code using its existing launch command/);
});


test('browser rejects retired local reference drafts and never falls back to a local API', async () => {
  let requests = 0;
  const api = intake({fetch: async () => {requests++; throw new Error('Unexpected fetch');}});
  assert.throws(() => api.normalizeSpec({name: 'Local', instructions: 'Read files', directory: '/work/project', paths: []}), /Local path references are not supported/);
  await assert.rejects(() => api.apiRequest('/service-workspaces'), /configured platform/);
  api.state.serviceOrigin = null;
  await assert.rejects(() => api.connectHosted('xent_s_test'), /no endpoint is configured/);
  assert.equal(requests, 0);
});

test('remote folder intake preserves arbitrary file extensions', async () => {
  const api = intake();
  const names = ['slides.key','certificate.pem','spec.pdf','photo.png','archive.zip','fixture.custom'];
  await api.addFiles(names.map(name=>file(`folder/${name}`, [0,255,128])));
  assert.deepEqual(Array.from(api.state.files, (entry:any)=>entry.path), names);
  for (const entry of api.state.files) assert.equal(entry.content, 'AP+A');
});

test('hosted connection shows authenticated free credits and the selected operation prices', async () => {
  const subject = intake({fetch: async (url: string) => response(url.endsWith('/capabilities') ? remoteCapabilities : url.endsWith('/subscription') ? remoteSubscription(1250000) : [remoteRecord()])});
  await subject.connectHosted('xent_s_test');
  assert.equal(subject.element('#hosted-plan').textContent, 'Free subscription · $0/month');
  assert.equal(subject.element('#hosted-monthly-credits').textContent, '$5.00');
  assert.equal(subject.element('#hosted-remaining-credits').textContent, '$3.75');
  assert.equal(subject.element('#hosted-credit-reset').textContent, '2026-11-01 UTC');
  assert.match(subject.element('#operation-credit-help').textContent, /Prepare \(approved-model\): \$0\.50 credits/);
  assert.match(subject.element('#operation-credit-help').textContent, /Run: \$0\.10 credits/);
  assert.match(subject.element('#operation-credit-help').textContent, /same request adds no charge/);
  subject.element('#model').value = 'unpriced-model'; subject.renderCredits();
  assert.match(subject.element('#operation-credit-help').textContent, /choose a priced model/);
  await subject.disconnectHosted();
  assert.equal(subject.element('#operation-credit-help').hidden, true);
  assert.equal(subject.element('#hosted-plan').textContent, '');
});

test('prepare, a disconnected run, and its replay refresh credits without double charging or persisting credentials', async () => {
  let used = 0, subscriptions = 0;
  const charged = new Map<string, string>(), stored: string[] = [];
  const subject = intake({localStorage: {setItem: (_key: string, value: string) => stored.push(value)}, fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/subscription')) {subscriptions++; return response(remoteSubscription(used));}
    if (url.endsWith('/workspaces')) return response([remoteRecord()]);
    if (url.endsWith('/prepare') || url.endsWith('/run')) {
      const prepare = url.endsWith('/prepare'), key = options.headers['idempotency-key'], replayed = charged.has(key);
      if (!replayed) {used += prepare ? 500000 : 100000; charged.set(key, url);}
      if (!prepare && !replayed) throw new Error('Response lost after admission');
      return response({callId: key, replayed, record: remoteRecord(prepare ? 'ready' : 'passed'), hosting: {cleanup: 'stopped'}, spec: spec([])});
    }
    throw new Error('Unexpected request');
  }});
  await subject.connectHosted('xent_s_test');
  await subject.executeWorkspace('prepare');
  assert.equal(subject.element('#hosted-remaining-credits').textContent, '$4.50');
  await subject.executeWorkspace('run');
  const uncertainKey = subject.state.attempt.key;
  assert.equal(subject.state.attempt.ambiguous, true);
  assert.equal(subject.element('#hosted-remaining-credits').textContent, '$4.40', 'Admission consumed credits even when the response was lost.');
  await subject.executeWorkspace('run', true);
  assert.equal(subject.state.attempt, null);
  assert.equal(subject.element('#hosted-remaining-credits').textContent, '$4.40');
  assert.equal(charged.size, 2); assert.equal(charged.has(uncertainKey), true);
  assert.equal(subscriptions, 6, 'Connect, fresh operation quotes, and each result refresh the authenticated balance.');
  assert.match(subject.element('#record-hosting').textContent, /Replayed result/);
  await subject.addFiles([{...file('native.cbor', [0, 255]), webkitRelativePath: ''}]);
  assert.ok(stored.every(value => !value.includes('xent_s_test')));
  assert.equal(JSON.stringify(subject.state.inspectedFiles).includes('xent_s_test'), false);
});

test('credit exhaustion refreshes the balance and preserves the last record without a new admission', async () => {
  let reads = 0, posts = 0;
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/subscription')) return response(remoteSubscription(reads++ ? 5000000 : 4900000));
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    if (url.endsWith('/run')) {posts++; return response({code: 'credits_exhausted', error: 'Monthly credits are exhausted.'}, 402);}
    return response(remoteRecord('ready'));
  }});
  await subject.connectHosted('xent_s_test');
  await subject.executeWorkspace('run');
  assert.equal(posts, 1); assert.equal(reads, 3);
  assert.equal(subject.state.records[0].state, 'ready'); assert.equal(subject.state.attempt, null);
  assert.equal(subject.element('#hosted-remaining-credits').textContent, '$0.00');
  assert.match(subject.element('#message').textContent, /credits are exhausted/);
});

test('subscription authentication errors preserve selection and never echo the credential', async () => {
  const denied = intake({fetch: async (url: string) => url.endsWith('/subscription') ? response({error: 'Expired xent_s_secret'}, 401) : response(remoteCapabilities)});
  denied.state.records = [remoteRecord()]; denied.state.selected = 'remote-1';
  await assert.rejects(() => denied.connectHosted('xent_s_secret'), error => !String(error).includes('xent_s_secret'));
  assert.equal(denied.state.remote, null); assert.equal(denied.state.selected, 'remote-1');
  let balanceReads = 0;
  const subject = intake({fetch: async (url: string) => {
    if (url.endsWith('/capabilities')) return response(remoteCapabilities);
    if (url.endsWith('/subscription')) return balanceReads++ >= 2 ? response({error: 'Revoked xent_s_secret'}, 403) : response(remoteSubscription());
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    return response({record: remoteRecord('passed'), callId: 'call-1'});
  }});
  await subject.connectHosted('xent_s_secret');
  await subject.executeWorkspace('run');
  assert.equal(subject.state.records[0].state, 'passed', 'A balance refresh error cannot erase completed execution.');
  assert.equal(subject.element('#hosted-remaining-credits').textContent, 'Unavailable');
  assert.equal(subject.element('#hosted-credit-error').hidden, false);
  assert.match(subject.element('#hosted-credit-error').textContent, /Reconnect with a valid credential/);
  assert.equal(subject.element('#hosted-credit-error').textContent.includes('xent_s_secret'), false);
});

test('fresh preparation refreshes prices, preserves the selected model, and shows the actual returned charge', async () => {
  let capabilityReads = 0, used = 0, posts = 0, body: any;
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) {
      capabilityReads++;
      return response(capabilityReads === 1 ? remoteCapabilities : {...remoteCapabilities, models: ['new-first-model', 'approved-model'], pricing: {...remoteCapabilities.pricing,
        prepareRates: [{model: 'new-first-model', amountMicroUsd: 200000, rateVersion: 'b'.repeat(64)}, {model: 'approved-model', amountMicroUsd: 250000, rateVersion: 'c'.repeat(64)}]}});
    }
    if (url.endsWith('/subscription')) return response(remoteSubscription(used));
    if (url.endsWith('/workspaces')) return response([remoteRecord()]);
    posts++; body = JSON.parse(options.body); used = 250000;
    return response({callId: 'prepared', record: remoteRecord('ready'), charge: {amountMicroUsd: 250000, rateVersion: 'c'.repeat(64), period: '2026-10'}});
  }});
  await subject.connectHosted('xent_s_test');
  subject.element('#model').value = 'approved-model';
  await subject.executeWorkspace('prepare');
  assert.equal(capabilityReads, 2); assert.equal(subject.element('#model').value, 'approved-model');
  assert.equal(posts, 0, 'A newly discovered price must be reviewed before admission.');
  assert.equal(subject.state.attempt, null);
  assert.match(subject.element('#message').textContent, /Review the updated price/);
  await subject.executeWorkspace('prepare');
  assert.equal(posts, 1); assert.equal(capabilityReads, 3);
  assert.equal(body.model, 'approved-model'); assert.equal(body.creditRateVersion, 'c'.repeat(64));
  assert.match(subject.element('#operation-credit-help').textContent, /Prepare \(approved-model\): \$0\.25 credits/);
  assert.match(subject.element('#operation-credit-help').textContent, /Last returned charge: \$0\.25 credits/);
  assert.equal(subject.element('#hosted-remaining-credits').textContent, '$4.75');
});

test('a changed price is a definite rejection, refreshes the quote, and waits for an explicit new operation', async () => {
  let changed = false, posts = 0;
  const keys: string[] = [], versions: string[] = [];
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response({...remoteCapabilities, pricing: {...remoteCapabilities.pricing,
      runRate: {amountMicroUsd: changed ? 200000 : 100000, rateVersion: (changed ? 'b' : 'a').repeat(64)}}});
    if (url.endsWith('/subscription')) return response(remoteSubscription());
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    if (url.endsWith('/run')) {
      posts++; keys.push(options.headers['idempotency-key']); versions.push(JSON.parse(options.body).creditRateVersion);
      if (posts === 1) {changed = true; return response({code: 'credit_price_changed', error: 'The quoted credit price changed.'}, 409);}
      return response({callId: 'explicit-run', record: remoteRecord('passed'), charge: {amountMicroUsd: 200000, rateVersion: 'b'.repeat(64), period: '2026-10'}});
    }
    return response(remoteRecord('ready'));
  }});
  await subject.connectHosted('xent_s_test'); await subject.executeWorkspace('run');
  assert.equal(posts, 1); assert.equal(subject.state.attempt, null); assert.equal(subject.state.records[0].state, 'ready');
  assert.equal(subject.element('#recover-request').hidden, true);
  assert.match(subject.element('#message').textContent, /Review the current price/);
  assert.match(subject.element('#operation-credit-help').textContent, /Run: \$0\.20 credits/);
  await subject.executeWorkspace('run');
  assert.equal(posts, 2); assert.notEqual(keys[0], keys[1]);
  assert.deepEqual(versions, ['a'.repeat(64), 'b'.repeat(64)]);
  assert.match(subject.element('#operation-credit-help').textContent, /Last returned charge: \$0\.20 credits/);
});

test('known pre-admission 503 errors restore the record and allow explicit retry without ambiguous recovery', async () => {
  for (const code of ['service_busy', 'credit_rate_not_configured', 'hosting_disabled', 'preparation_disabled', 'model_access_not_configured']) {
    let posts = 0;
    const subject = intake({fetch: async (url: string, options: any) => {
      if (url.endsWith('/capabilities')) return response(remoteCapabilities);
      if (url.endsWith('/subscription')) return response(remoteSubscription());
      if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
      if (options.method === 'POST') {posts++; return response({code, error: 'No operation was admitted.'}, 503);}
      return response(remoteRecord('ready'));
    }});
    await subject.connectHosted('xent_s_test'); await subject.executeWorkspace('run');
    assert.equal(posts, 1, code); assert.equal(subject.state.attempt, null, code);
    assert.equal(subject.state.records[0].state, 'ready', code); assert.equal(subject.element('#recover-request').hidden, true, code);
    assert.equal(subject.element('#run-workspace').disabled, false, code);
    assert.equal(subject.element('#message').textContent, 'No operation was admitted.', code);
  }
});

test('recovery retains the original quote and charge while current prices change', async () => {
  let capabilityReads = 0, runs = 0;
  const bodies: any[] = [], keys: string[] = [];
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) {capabilityReads++; return response(structuredClone(remoteCapabilities));}
    if (url.endsWith('/subscription')) return response(remoteSubscription(100000));
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    bodies.push(JSON.parse(options.body)); keys.push(options.headers['idempotency-key']);
    if (++runs === 1) throw new Error('Disconnected after admission');
    return response({callId: 'original-run', replayed: true, record: remoteRecord('passed'), charge: {amountMicroUsd: 100000, rateVersion: 'a'.repeat(64), period: '2026-10'}});
  }});
  await subject.connectHosted('xent_s_test'); await subject.executeWorkspace('run');
  subject.state.remote.capabilities.pricing.runRate = {amountMicroUsd: 200000, rateVersion: 'b'.repeat(64)};
  await subject.executeWorkspace('run', true);
  assert.equal(capabilityReads, 2, 'Recovery must not requote an admitted operation.');
  assert.equal(keys[0], keys[1]); assert.equal(bodies[0].creditRateVersion, 'a'.repeat(64));
  assert.deepEqual(bodies[1], bodies[0]);
  assert.match(subject.element('#operation-credit-help').textContent, /Run: \$0\.20 credits/);
  assert.match(subject.element('#operation-credit-help').textContent, /Last returned charge: \$0\.10 credits \(replayed; no additional charge\)/);
});

test('manual Refresh updates tariffs and missing prices prevent a fresh admission', async () => {
  let hasRate = true, posts = 0;
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response({...remoteCapabilities, pricing: {...remoteCapabilities.pricing, runRate: hasRate ? remoteCapabilities.pricing.runRate : null}});
    if (url.endsWith('/subscription')) return response(remoteSubscription());
    if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
    if (options.method === 'POST') posts++;
    return response(remoteRecord('ready'));
  }});
  await subject.connectHosted('xent_s_test');
  hasRate = false; await subject.refreshRecords();
  assert.match(subject.element('#operation-credit-help').textContent, /Run: price unavailable/);
  await subject.executeWorkspace('run');
  assert.equal(posts, 0); assert.equal(subject.state.attempt, null); assert.equal(subject.state.records[0].state, 'ready');
  assert.match(subject.element('#message').textContent, /run price is unavailable/);
});

test('unknown server failures remain ambiguous and retain their original admission key', async () => {
  for (const failure of [{status: 500}, {status: 502}, {status: 503, code: 'result_persistence_failed'}]) {
    let posts = 0;
    const subject = intake({fetch: async (url: string) => {
      if (url.endsWith('/capabilities')) return response(remoteCapabilities);
      if (url.endsWith('/subscription')) return response(remoteSubscription());
      if (url.endsWith('/workspaces')) return response([remoteRecord('ready')]);
      posts++; return response({...failure, error: 'Execution outcome is uncertain.'}, failure.status);
    }});
    await subject.connectHosted('xent_s_test'); await subject.executeWorkspace('run');
    assert.equal(posts, 1); assert.equal(subject.state.attempt.ambiguous, true);
    assert.equal(subject.state.attempt.body.creditRateVersion, 'a'.repeat(64));
    assert.equal(subject.element('#recover-request').hidden, false);
    await subject.executeWorkspace('run'); assert.equal(posts, 1, 'An uncertain request cannot start a fresh operation.');
  }
});


const browserClerkKey = `pk_test_${Buffer.from('accounts.example.test$').toString('base64')}`;
function clerkSession(subject: any, user = 'user-a', session = 'session-a') {
  let tokens = 0;
  subject.state.authConfigured = true; subject.state.authKey = browserClerkKey; subject.state.authIssuer = 'https://accounts.example.test';
  subject.state.clerk = {user: {id: user}, session: {id: session, getToken: async (options: any) => {assert.equal(options, undefined); return `session-token-${++tokens}`;}}};
  return () => tokens;
}
function clerkCapabilities() {return {...remoteCapabilities, authentication: {mode: 'clerk', publishableKey: browserClerkKey, issuer: 'https://accounts.example.test'}};}

test('Clerk discovers the configured platform anonymously, then requests the current session token for every remote request', async () => {
  const calls: any[] = [];
  const subject = intake({fetch: async (url: string, options: any) => {
    calls.push({url, options});
    return response(url.endsWith('/capabilities') ? clerkCapabilities() : url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord()]);
  }});
  const tokenCount = clerkSession(subject);
  await subject.connectHosted('xent_s_ignored');
  assert.equal(calls[0].options.headers, undefined); assert.equal(calls[0].options.credentials, 'omit'); assert.equal(calls[0].options.redirect, 'error');
  assert.equal(tokenCount(), 3); assert.equal(subject.state.remote.token, undefined);
  assert.deepEqual(calls.slice(1).map(call => call.options.headers.authorization), ['Bearer session-token-1', 'Bearer session-token-2', 'Bearer session-token-3']);
  await subject.apiRequest('/subscription'); assert.equal(tokenCount(), 4);
  subject.renderConnection();
  assert.equal(subject.element('#hosted-credential-label').hidden, true); assert.equal(subject.element('#hosted-credential').required, false); assert.equal(subject.element('#hosted-credential').disabled, true);
  assert.equal(subject.element('#hosted-user-button').hidden, false);
});

test('Clerk refuses mismatched discovery before sending a session token, and disconnected requests never fall back', async () => {
  for (const authentication of [{mode: 'operator-issued-bearer'}, {mode: 'clerk', publishableKey: 'another-key', issuer: 'https://accounts.example.test'}, {mode: 'clerk', publishableKey: browserClerkKey, issuer: 'https://another.example.test'}]) {
    const calls: any[] = [];
    const subject = intake({fetch: async (_url: string, options: any) => {calls.push(options); return response({...remoteCapabilities, authentication});}});
    const tokenCount = clerkSession(subject);
    await assert.rejects(() => subject.connectHosted(''), /does not use this page/);
    assert.equal(tokenCount(), 0); assert.equal(calls.length, 1); assert.equal(calls[0].headers, undefined);
    await assert.rejects(() => subject.apiRequest('/service-workspaces', 'GET', undefined, {}, null), /configured platform/);
    assert.equal(calls.length, 1); assert.equal(tokenCount(), 0);
  }
});

test('Clerk account changes discard pending workspace responses and clear tenant records', async () => {
  let finish: (value: any) => void = () => {};
  let waiting = false;
  const subject = intake({fetch: async (url: string) => {
    if (waiting) return new Promise(resolve => {finish = resolve;});
    return response(url.endsWith('/capabilities') ? clerkCapabilities() : url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord()]);
  }});
  clerkSession(subject); await subject.connectHosted(''); waiting = true;
  const pending = subject.refreshRecords();
  await new Promise(resolve => setImmediate(resolve));
  subject.state.clerk.user = {id: 'user-b'}; subject.state.clerk.session = {id: 'session-b'};
  subject.resetHostedSession();
  finish(response([{...remoteRecord(), id: 'old-user-secret-workspace'}]));
  await assert.rejects(() => pending, /session changed/);
  assert.equal(subject.state.remote, null); assert.equal(subject.state.selected, null); assert.equal(subject.state.records.length, 0); assert.equal(subject.state.inspectedFiles, null);
});

test('Clerk null tokens and unauthorized sessions disconnect without falling back to operator credentials', async () => {
  for (const expiry of ['null-token', 'unauthorized']) {
    let calls = 0, expired = false;
    const subject = intake({fetch: async (url: string) => {calls++; return expired ? response({error: 'Session expired'}, 401) : response(url.endsWith('/capabilities') ? clerkCapabilities() : url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord()]);}});
    clerkSession(subject); await subject.connectHosted(''); const connectedCalls = calls; expired = true;
    if (expiry === 'null-token') subject.state.clerk.session.getToken = async () => null;
    await assert.rejects(() => subject.apiRequest('/subscription'));
    assert.equal(subject.state.remote, null); assert.equal(subject.state.records.length, 0);
    assert.equal(calls - connectedCalls, expiry === 'null-token' ? 0 : 1);
  }
});


test('file inspection uses the files route and preserves bytes and executable metadata', async () => {
  const files = [{path: 'run.sh', content: 'echo ok', executable: true}, {path: 'native.cbor', content: 'AP+A', encoding: 'base64'}];
  const calls: string[] = [];
  const subject = intake({fetch: async (url: string) => {calls.push(url); return response({files});}});
  subject.state.remote = {origin: subject.state.serviceOrigin, token: 'xent_s_test'};
  subject.state.selected = 'remote-1';
  await subject.inspectFiles();
  assert.deepEqual(calls, ['https://runtime.example/v1/workspaces/remote-1/files']);
  assert.equal(subject.state.inspectedFiles[0].executable, true);
  assert.equal(subject.state.inspectedFiles[1].content, 'AP+A');
  assert.throws(() => subject.remotePath('/service-workspaces/remote-1/export'), /Unsupported/);
});

test('allowlisted examples load as byte-preserving drafts without platform requests or spending', async () => {
  for (const example of ['astronomy-checkout', 'order-fulfillment']) {
    const calls: any[] = [];
    const subject = intake({location: {href: `https://xentropy.tech/services?example=${example}`}, fetch: async (url: string, options: any) => {
      calls.push({url, options});
      return {ok: true, text: async () => JSON.stringify({...spec([{path: 'fixture.cbor', content: 'AP+A', encoding: 'base64'}]), command: ['node', 'test.js']})};
    }});
    await subject.loadExample();
    assert.equal(calls.length, 1); assert.equal(calls[0].url, `/resources/demos/${example}.workspace.json`);
    assert.equal(calls[0].options.redirect, 'error');
    assert.equal(subject.state.files[0].content, 'AP+A');
    assert.deepEqual(Array.from(subject.state.command), ['node', 'test.js']);
    assert.match(subject.element('#message').textContent, /no credits have been spent/);
    assert.equal(subject.state.records.length, 0);
  }
});

test('unknown or invalid examples preserve the current draft', async () => {
  let calls = 0;
  const subject = intake({location: {href: 'https://xentropy.tech/services?example=../../private'}, fetch: async () => {calls++; throw new Error('Unexpected fetch');}});
  subject.state.files = [encoded('keep.bin', 'AP+A')];
  await subject.loadExample();
  assert.equal(calls, 0); assert.equal(subject.state.files[0].path, 'keep.bin');
  assert.match(subject.element('#message').textContent, /example is not available/);
  const invalid = intake({location: {href: 'https://xentropy.tech/services?example=order-fulfillment'}, fetch: async () => ({ok: true, text: async () => JSON.stringify({...spec([]), directory: '/private'})})});
  invalid.state.files = [encoded('keep.bin', 'AP+A')];
  await invalid.loadExample();
  assert.equal(invalid.state.files[0].path, 'keep.bin');
  assert.match(invalid.element('#message').textContent, /Local path references/);
});


test('example launches consume their URL and preserve edits made while loading', async () => {
  let finish: (value: string) => void = () => {};
  const pending = new Promise<string>(resolve => {finish = resolve;});
  const urls: string[] = [];
  const subject = intake({location: {href: 'https://xentropy.tech/services?example=order-fulfillment&view=files#draft'}, history: {replaceState: (_state: unknown, _unused: string, url: string) => urls.push(url)}, fetch: async () => ({ok: true, text: () => pending})});
  const loading = subject.loadExample();
  subject.element('#workspace-name').value = 'My edited draft'; subject.saveDraft();
  finish(JSON.stringify(spec([]))); await loading;
  assert.deepEqual(urls, ['/services?view=files#draft']);
  assert.equal(subject.element('#workspace-name').value, 'My edited draft');
  assert.match(subject.element('#message').textContent, /your edits were kept/);
});

test('a Clerk account change aborts a pending connection and lets the new account connect', async () => {
  let oldSignal: AbortSignal | undefined;
  let notifyStalled: () => void = () => {};
  const stalled = new Promise<void>(resolve => {notifyStalled = resolve;});
  let firstSubscription = true;
  const subject = intake({fetch: async (url: string, options: any) => {
    if (url.endsWith('/capabilities')) return response(clerkCapabilities());
    if (url.endsWith('/subscription') && firstSubscription) {
      firstSubscription = false; oldSignal = options.signal; notifyStalled();
      return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('Aborted'))));
    }
    return response(url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord()]);
  }});
  clerkSession(subject); subject.autoConnectHosted(); await stalled;
  assert.equal(subject.state.connecting, true); assert.equal(subject.state.busy, true);
  clerkSession(subject, 'user-b', 'session-b'); subject.resetHostedSession(); subject.autoConnectHosted();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(oldSignal?.aborted, true);
  assert.equal(subject.state.connecting, false); assert.equal(subject.state.busy, false);
  assert.equal(subject.state.remote.userId, 'user-b'); assert.equal(subject.state.records[0].id, 'remote-1');
});


test('example loading cannot mix its instructions with an in-flight file upload in either completion order', async () => {
  for (const first of ['example', 'upload']) {
    let finishExample: (value: string) => void = () => {}, finishRead: (value: ArrayBuffer) => void = () => {};
    const exampleText = new Promise<string>(resolve => {finishExample = resolve;});
    const fileBytes = new Promise<ArrayBuffer>(resolve => {finishRead = resolve;});
    const subject = intake({location: {href: 'https://xentropy.tech/services?example=order-fulfillment'}, fetch: async () => ({ok: true, text: () => exampleText})});
    subject.element('#workspace-name').value = 'My draft'; subject.element('#workspace-instructions').value = 'My instructions';
    subject.state.command = ['node', 'old-client.js']; subject.state.files = [encoded('old-client.js')];
    const loading = subject.loadExample();
    const uploading = subject.addFiles([{name: 'new-client.js', size: 1, arrayBuffer: () => fileBytes}]);
    const example = JSON.stringify({name: 'Example', instructions: 'Example instructions', command: ['sh', 'run-example.sh'], files: [encoded('run-example.sh')]});
    if (first === 'example') {finishExample(example); await loading; finishRead(Uint8Array.of(1).buffer); await uploading;}
    else {finishRead(Uint8Array.of(1).buffer); await uploading; finishExample(example); await loading;}
    assert.equal(subject.element('#workspace-name').value, 'My draft');
    assert.equal(subject.element('#workspace-instructions').value, 'My instructions');
    assert.deepEqual(Array.from(subject.state.command), ['node', 'old-client.js']);
    assert.deepEqual(Array.from(subject.state.files, (entry: any) => entry.path), ['old-client.js', 'new-client.js']);
  }
});

test('folder traversal protects the draft before its first asynchronous directory batch', async () => {
  let finishExample: (value: string) => void = () => {}, finishBatch: (value: unknown[]) => void = () => {};
  const exampleText = new Promise<string>(resolve => {finishExample = resolve;});
  const subject = intake({location: {href: 'https://xentropy.tech/services?example=order-fulfillment'}, fetch: async () => ({ok: true, text: () => exampleText})});
  subject.element('#workspace-name').value = 'My folder draft'; subject.state.files = [encoded('old-client.js')];
  const loading = subject.loadExample();
  let batches = 0;
  const root = {name: 'service', isDirectory: true, isFile: false, createReader: () => ({readEntries: (resolve: (value: unknown[]) => void) => {if (batches++ === 0) finishBatch = resolve; else resolve([]);}})};
  subject.wireDropZone();
  const dropping = subject.element('#context-dropzone').ondrop(dropEvent([{kind: 'file', webkitGetAsEntry: () => root}]));
  finishExample(JSON.stringify({name: 'Example', instructions: 'Example', files: [encoded('run-example.sh')]})); await loading;
  finishBatch([droppedFile('new-client.js', [1])]); await dropping;
  assert.equal(subject.element('#workspace-name').value, 'My folder draft');
  assert.deepEqual(Array.from(subject.state.files, (entry: any) => entry.path), ['old-client.js', 'new-client.js']);
});


test('account rendering keeps signed-in platform failures distinct from sign-in and session expiry', async () => {
  let failed = true;
  const subject = intake({fetch: async (url: string) => url.endsWith('/subscription') && failed ? response({error: 'Platform temporarily unavailable.'}, 503) : response(url.endsWith('/capabilities') ? clerkCapabilities() : url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord()])});
  clerkSession(subject); subject.state.clerk.user.primaryEmailAddress = {emailAddress: 'ada@example.test'};
  await assert.rejects(() => subject.connectHosted(), /temporarily unavailable/);
  subject.renderConnection();
  assert.equal(subject.element('#account-title').textContent, 'Welcome back');
  assert.equal(subject.element('#account-identity').textContent, 'ada@example.test');
  assert.match(subject.element('#hosted-auth-status').textContent, /Signed in/);
  assert.equal(subject.element('#hosted-account').hidden, true);
  assert.equal(subject.element('#hosted-connection').hidden, true);
  assert.equal(subject.element('#retry-connection').hidden, false);
  assert.equal(subject.element('#runtime-state').textContent, 'Platform connection failed');
  failed = false; await subject.connectHosted();
  assert.equal(subject.state.connectionError, null); assert.equal(subject.element('#retry-connection').hidden, true);
  subject.state.clerk.session.getToken = async () => null;
  await assert.rejects(() => subject.apiRequest('/subscription'), /session has expired/);
  assert.equal(subject.element('#hosted-sign-in').textContent, 'Sign in again');
  assert.equal(subject.element('#hosted-account').hidden, false);
  assert.equal(subject.element('#hosted-sign-up').hidden, true);
  assert.equal(subject.element('#retry-connection').hidden, true);
  assert.equal(subject.element('#runtime-state').textContent, 'Session expired');
});

test('allowlisted auth entries are consumed once and preserve example, query values, and hash', async () => {
  for (const intent of ['sign-in', 'sign-up']) {
    const urls: string[] = [], opened: string[] = [];
    const subject = intake({location: {href: `https://xentropy.tech/services?auth=${intent}&example=order-fulfillment&source=header#account-access`}, history: {replaceState: (_state: unknown, _unused: string, url: string) => urls.push(url)}});
    subject.state.clerk = {openSignIn: () => opened.push('sign-in'), openSignUp: () => opened.push('sign-up')};
    subject.consumeAuthIntent(); subject.openRequestedAuth(); subject.openRequestedAuth();
    assert.deepEqual(urls, ['/services?example=order-fulfillment&source=header#account-access']);
    assert.deepEqual(opened, [intent]);
    subject.state.clerk.user = {id: 'user'}; subject.state.clerk.session = {id: 'session'};
    subject.consumeAuthIntent(); subject.openRequestedAuth();
    assert.deepEqual(opened, [intent], 'A signed-in direct entry never reopens the modal.');
  }
  const subject = intake({location: {href: 'https://xentropy.tech/services?auth=https://untrusted.test'}});
  subject.consumeAuthIntent(); assert.equal(subject.state.requestedAuth, null);
});

test('sign-in remains available without an endpoint, and provider errors offer only reload sign-in', () => {
  const subject = intake(); subject.state.serviceOrigin = null; subject.state.authConfigured = true;
  subject.state.clerk = {openSignIn() {}, openSignUp() {}};
  subject.renderConnection();
  assert.equal(subject.element('#hosted-account').hidden, false);
  assert.equal(subject.element('#hosted-sign-in').disabled, false);
  assert.equal(subject.element('#runtime-state').textContent, 'Platform unavailable');
  assert.equal(subject.element('#retry-connection').hidden, true);
  subject.state.authError = 'Account sign-in could not load.'; subject.renderConnection();
  assert.equal(subject.element('#reload-sign-in').hidden, false);
  assert.equal(subject.element('#hosted-account').hidden, true);
  assert.equal(subject.element('#retry-connection').hidden, true);
});


test('a late token-refresh failure from the previous account cannot disconnect the current account', async () => {
  const subject = intake({fetch: async (url: string) => response(url.endsWith('/capabilities') ? clerkCapabilities() : url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord()])});
  clerkSession(subject); await subject.connectHosted();
  let rejectOldToken: (reason: Error) => void = () => {};
  subject.state.clerk.session.getToken = () => new Promise((_resolve, reject) => {rejectOldToken = reject;});
  const oldRequest = subject.apiRequest('/subscription');
  clerkSession(subject, 'user-b', 'session-b'); subject.resetHostedSession(); await subject.connectHosted();
  rejectOldToken(new Error('Old session refresh failed'));
  await assert.rejects(() => oldRequest, /session changed/);
  assert.equal(subject.state.remote.userId, 'user-b');
  assert.equal(subject.state.connectionError, null); assert.equal(subject.state.sessionExpired, false);
  assert.equal(subject.element('#runtime-state').textContent, 'Connected to Xentropy');
  assert.equal(subject.element('#retry-connection').hidden, true);
});


test('a temporary token refresh error preserves an uncertain request and its recovery key', async () => {
  const subject = intake({fetch: async (url: string) => response(url.endsWith('/capabilities') ? clerkCapabilities() : url.endsWith('/subscription') ? remoteSubscription() : [remoteRecord('ready')])});
  clerkSession(subject); await subject.connectHosted();
  const remote = subject.state.remote;
  subject.state.attempt = {id: 'remote-1', key: 'recover-this-request', ambiguous: true};
  subject.state.clerk.session.getToken = async () => {throw new Error('Temporarily offline');};
  await subject.refreshSubscription();
  assert.equal(subject.state.remote, remote);
  assert.equal(subject.state.attempt.key, 'recover-this-request');
  assert.equal(subject.state.attempt.ambiguous, true);
  assert.equal(subject.state.sessionExpired, false);
  assert.match(subject.state.remote.subscriptionError, /unavailable/);
});
