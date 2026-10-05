import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Exercise the shipped intake code without browser startup or a duplicate implementation.
function intake() {
  const elements = new Map<string, any>();
  const element = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, { value: '', textContent: '', hidden: false, classList: { toggle() {} }, replaceChildren() {}, append() {}, setAttribute() {} });
    return elements.get(selector);
  };
  const context = vm.createContext({
    document: { querySelector: element, createElement: () => ({ setAttribute() {}, append() {} }) },
    localStorage: { setItem() {} }, TextEncoder, TextDecoder, Uint8Array, structuredClone, btoa, atob,
  });
  const source = readFileSync(new URL('../web/services.js', import.meta.url), 'utf8');
  const startup = /initialize\(\)\.catch\(error => message\(error\.message, true\)\);\s*$/;
  assert.match(source, startup, 'Update the test harness if browser startup changes.');
  vm.runInContext(source.replace(startup, '') + '\nglobalThis.intake = {normalizeSpec, addFiles, state, specification};', context);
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
