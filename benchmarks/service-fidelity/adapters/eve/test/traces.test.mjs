import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportEveTraces, sanitizeTrace, viewerEvents, writeTraceEvidence } from '../lib/traces.mjs';

const env = { OPENAI_API_KEY: 'private-model-key', VERCEL_TOKEN: 'private-vercel-token' };
const stream = [
  { type: 'message.received', data: { message: 'Prepare the service', sequence: 1, turnId: 'turn-1' } },
  { type: 'reasoning.appended', data: { reasoningDelta: 'Inspect ', stepIndex: 0, sequence: 2 } },
  { type: 'reasoning.appended', data: { reasoningDelta: 'contract.', stepIndex: 0, sequence: 3 } },
  { type: 'reasoning.completed', data: { reasoning: 'Inspect contract.', stepIndex: 0, sequence: 4 } },
  { type: 'message.appended', data: { messageDelta: 'Reading.', stepIndex: 0, sequence: 5 } },
  { type: 'message.completed', data: { message: 'Reading.', stepIndex: 0, sequence: 6 } },
  { type: 'actions.requested', data: { actions: [{ kind: 'tool-call', callId: 'shell-1', toolName: 'shell', input: { command: 'cat contract.json' } }], sequence: 7 } },
  { type: 'action.result', data: { status: 'failed', result: { kind: 'tool-result', callId: 'shell-1', toolName: 'shell', output: { stderr: 'missing file', truncated: true } }, sequence: 8 } },
  { type: 'turn.failed', data: { code: 'execution_failed', message: 'Failure', sequence: 9 } },
];

test('viewer export preserves tool pairing, completed text, reasoning and source indexes', () => {
  const entries = viewerEvents({ events: stream, prompt: 'Prepare the service', model: 'gpt-6-luna' });
  assert.equal(entries.filter(entry => entry.role === 'user').length, 1);
  assert.equal(entries.filter(entry => entry.type === 'thinking').length, 1);
  assert.deepEqual(entries.find(entry => entry.type === 'thinking').sourceEvents, [1, 2, 3]);
  assert.equal(entries.filter(entry => entry.content === 'Reading.').length, 1);
  const call = entries.find(entry => entry.tool_calls).tool_calls[0];
  const result = entries.find(entry => entry.role === 'tool');
  assert.equal(call.id, result.tool_call_id);
  assert.equal(call.function.name, result.name);
  assert.deepEqual(JSON.parse(call.function.arguments), { command: 'cat contract.json' });
  assert.deepEqual(JSON.parse(result.content), { stderr: 'missing file', truncated: true });
  assert.equal(result.is_error, true);
  assert.equal(entries.some(entry => entry.type === 'error' && entry.text === 'Failure'), true);
  assert.equal(entries.some(entry => entry.timestamp), false);
});

test('interrupted text deltas remain recorded and unknown events remain visible', () => {
  const entries = viewerEvents({ model: 'gpt-6-luna', events: [
    { type: 'message.appended', data: { messageDelta: 'Partial ', sequence: 1 } },
    { type: 'message.appended', data: { messageDelta: 'answer', sequence: 2 } },
    { type: 'future.event', data: { retained: true } },
  ], errorCode: 'timeout' });
  const partial = entries.find(entry => entry.role === 'assistant');
  assert.equal(partial.content, 'Partial answer');
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.sourceEvents, [0, 1]);
  assert.equal(entries.some(entry => entry.role === 'system' && entry.content.includes('future.event')), true);
});

test('redaction excludes credentials in nested fields, outputs and OTLP attributes without truncation', () => {
  const text = 'x'.repeat(20_000);
  const original = { authorization: 'Basic hidden', nested: [
    { output: `private-model-key private-vercel-token ${text}` },
    { key: 'api_key', value: { stringValue: 'unknown-secret' } },
    { note: 'password=unconfigured-password Bearer uncatalogued-token' },
    { CUSTOM_SECRET: 'unknown-custom-secret', AWS_SESSION_TOKEN: 'unknown-session-token' },
  ] };
  const stats = { redactions: 0 };
  const sanitized = sanitizeTrace(original, env, stats);
  const encoded = JSON.stringify(sanitized);
  for (const secret of ['Basic hidden', 'private-model-key', 'private-vercel-token', 'unknown-secret', 'unconfigured-password', 'uncatalogued-token', 'unknown-custom-secret', 'unknown-session-token']) assert.equal(encoded.includes(secret), false);
  assert.equal(sanitized.nested[0].output.endsWith(text), true);
  assert.equal(original.authorization, 'Basic hidden');
  assert.ok(stats.redactions >= 6);
});

test('archive persists sanitized source events and valid hashes, excludes runtime secrets and symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eve-traces-test-'));
  try {
    const runtime = join(root, 'runtime');
    await mkdir(runtime);
    const events = [...stream, { type: 'future.event', data: { text: 'private-model-key' } }];
    await writeTraceEvidence(join(runtime, 'evidence'), { events, prompt: 'Prepare the service', model: 'gpt-6-luna', errorCode: 'timeout' }, env);
    // Simulate a kill after the atomic source snapshot but during derivative updates.
    await writeFile(join(runtime, 'evidence', 'events.jsonl'), '{');
    await writeFile(join(runtime, '.env'), 'do-not-copy');
    const traceId = 'a'.repeat(32);
    const segments = join(runtime, '.eve', 'traces', 'v1', traceId, 'segments');
    await mkdir(segments, { recursive: true });
    await writeFile(join(segments, `${'b'.repeat(16)}.otlp.json`), JSON.stringify({ resourceSpans: [{ secret: 'private-vercel-token' }] }));
    await writeFile(join(segments, `${'d'.repeat(16)}.otlp.json`), '{');
    await symlink(join(runtime, '.env'), join(segments, `${'c'.repeat(16)}.otlp.json`));
    const destination = join(root, 'export');
    const artifacts = await exportEveTraces({ runtime, destination, request: { model: 'gpt-6-luna', prompt: 'Prepare the service' }, measurement: { state: 'failed', errorCode: 'timeout' }, env });
    assert.equal(artifacts.directory, destination);
    const manifest = JSON.parse(await readFile(join(destination, 'manifest.json'), 'utf8'));
    assert.equal(manifest.complete, false);
    assert.equal(manifest.otlpSegments, 1);
    assert.equal(manifest.archiveGaps.length, 1);
    assert.equal(manifest.eventCount, events.length);
    for (const item of manifest.files) {
      const bytes = await readFile(join(destination, item.file));
      assert.equal(bytes.length, item.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), item.sha256);
      assert.equal(bytes.toString().includes('private-model-key'), false);
      assert.equal(bytes.toString().includes('private-vercel-token'), false);
    }
    assert.equal(manifest.files.some(item => item.file.includes('.env')), false);
    const restored = (await readFile(join(destination, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(restored, sanitizeTrace(events, env));
    await assert.rejects(exportEveTraces({ runtime, destination, request: {}, measurement: {}, env }), { code: 'EEXIST' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('missing event capture produces an explicit archive gap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eve-traces-gap-'));
  try {
    const runtime = join(root, 'runtime');
    await mkdir(runtime);
    await exportEveTraces({ runtime, destination: join(root, 'export'), request: { prompt: 'Prepare service', model: 'gpt-6-luna' }, measurement: { state: 'failed', errorCode: 'timeout' }, env });
    const manifest = JSON.parse(await readFile(join(root, 'export', 'manifest.json'), 'utf8'));
    assert.equal(manifest.complete, false);
    assert.equal(manifest.eventCount, 0);
    assert.equal(manifest.errorCode, 'timeout');
  } finally { await rm(root, { recursive: true, force: true }); }
});


test('split secrets are removed from every raw message, reasoning and tool-input fragment', () => {
  const events = [
    { type: 'message.appended', data: { messageDelta: 'Before private-', stepIndex: 0 } },
    { type: 'message.appended', data: { messageDelta: 'model-key after', stepIndex: 0 } },
    { type: 'reasoning.appended', data: { reasoningDelta: 'private-vercel-', stepIndex: 1 } },
    { type: 'reasoning.appended', data: { reasoningDelta: 'token', stepIndex: 1 } },
    { type: 'action.input.appended', data: { inputTextDelta: 'private-', callId: 'call-1' } },
    { type: 'action.input.appended', data: { inputTextDelta: 'model-key', callId: 'call-1' } },
  ];
  const stats = { redactions: 0 };
  const sanitized = sanitizeTrace({ events }, env, stats);
  assert.equal(stats.redactions, 3);
  assert.equal(sanitized.events[0].data.messageDelta, 'Before [REDACTED]');
  assert.equal(sanitized.events[1].data.messageDelta, '[REDACTED] after');
  for (const entry of sanitized.events.slice(2)) assert.equal(Object.values(entry.data)[0], '[REDACTED]');
  assert.equal(events[0].data.messageDelta, 'Before private-');
  const secondPass = { redactions: 0 };
  assert.deepEqual(sanitizeTrace(sanitized, env, secondPass), sanitized);
  assert.equal(secondPass.redactions, 0);
});

test('export preserves checkpoint redaction counts instead of resetting them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eve-traces-redactions-'));
  try {
    const runtime = join(root, 'runtime');
    const checkpoint = await writeTraceEvidence(join(runtime, 'evidence'), { events: [
      { type: 'message.completed', data: { message: 'private-model-key' } },
    ], model: 'glm', errorCode: 'timeout' }, env);
    assert.equal(checkpoint.redactions, 1);
    await exportEveTraces({ runtime, destination: join(root, 'export'), request: {}, measurement: { state: 'failed', errorCode: 'timeout' }, env });
    const manifest = JSON.parse(await readFile(join(root, 'export', 'manifest.json'), 'utf8'));
    assert.equal(manifest.redactions, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
