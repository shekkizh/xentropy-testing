import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareEveWorkspace } from '../src/eve/prepare.js';

const request = { prompt: 'Private workspace instructions.', model: 'zai/glm-5.3-flash', sandboxName: 'disposable-sandbox', timeoutMs: 1000 };

test('trusted launcher retains opaque evidence identity and removes its private request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eve-wrapper-test-'));
  try {
    const adapter = join(directory, 'adapter');
    await mkdir(adapter);
    await writeFile(join(adapter, 'run.mjs'), `
import { readFile, writeFile } from 'node:fs/promises';
const [requestPath, resultPath] = process.argv.slice(2);
const request = JSON.parse(await readFile(requestPath, 'utf8'));
await writeFile(resultPath, JSON.stringify({ state: 'completed', model: request.model, observedModels: [request.model], usage: { inputTokens: 8, outputTokens: 2 }, durationMs: 1, toolCalls: 1, summary: 'Prepared.', errorCode: null }));
`);
    const traces = join(directory, 'evidence');
    const result = await prepareEveWorkspace(request, { signal: AbortSignal.timeout(5000), adapterRoot: adapter, traceDirectory: traces });
    assert.equal(result.state, 'completed');
    assert.match(result.traceId!, /^prepare-[A-Za-z0-9]+$/);
    const operation = join(traces, result.traceId!);
    assert.deepEqual(await readdir(operation), ['result.json']);
    assert.equal((await readFile(join(operation, 'result.json'), 'utf8')).includes(request.prompt), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('trusted launcher stops cancelled adapter processes and removes private request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eve-wrapper-cancel-test-'));
  try {
    const adapter = join(directory, 'adapter');
    await mkdir(adapter);
    await writeFile(join(adapter, 'run.mjs'), `setInterval(() => {}, 1000);`);
    const traces = join(directory, 'evidence');
    const controller = new AbortController();
    const pending = prepareEveWorkspace(request, { signal: controller.signal, adapterRoot: adapter, traceDirectory: traces });
    const timer = setTimeout(() => controller.abort(new Error('cancelled-test')), 100);
    try { await assert.rejects(pending, /cancelled-test/); } finally { clearTimeout(timer); }
    for (const name of await readdir(traces)) assert.equal((await readdir(join(traces, name))).includes('request.json'), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
