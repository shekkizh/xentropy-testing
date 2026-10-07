import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareControlled, REMOTE_FILE_HELPER } from '../runtime/controlled.mjs';

const server = { path: 'server.mjs', content: 'import net from "node:net"; // candidate text' };
const initialFiles = [{ path: 'task.md', content: 'Public task only.' }];
const base = { prompt: 'Exact common public task instruction.', model: 'test-model', reasoningEffort: 'high',
  apiKey: 'sk-test-secret-value', timeoutMs: 1000, maxOutputTokens: 100, maxModelCalls: 4, initialFiles };
const message = text => ({ id: 'message-id', type: 'message', role: 'assistant', phase: 'final_answer',
  status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
const call = (name, args, callId = name) => ({ id: 'fc-' + callId, type: 'function_call',
  status: 'completed', name, arguments: JSON.stringify(args), call_id: callId });
const response = (output, extra = {}) => ({ model: base.model, service_tier: 'default', status: 'completed', output,
  usage: { input_tokens: 11, output_tokens: 20, output_tokens_details: { reasoning_tokens: 7 } }, ...extra });
function provider(responses, requests = []) {
  return async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    requests.push({ body: JSON.parse(options.body), options });
    const next = responses.shift();
    assert.ok(next, 'no unauthorized extra provider request');
    if (next instanceof Error) throw next;
    return { ok: true, status: 200, json: async () => next };
  };
}
function noSandbox() {
  return new Proxy({}, { get() { assert.fail('non-executing arm accessed sandbox'); } });
}
function remoteSandbox({ commandResult = { stdout: 'ok', stderr: '', exitCode: 0 }, hang = false, freezeFailure = false } = {}) {
  const requests = [], map = new Map(initialFiles.map(file => [file.path, file.content])); let frozen = 0;
  const sandbox = {
    async runCommand(params) {
      assert.equal(frozen, 0, 'no commands after freeze');
      assert.equal(params.cwd, '/candidate'); assert.equal(params.detached, true);
      assert.ok(params.signal instanceof AbortSignal); assert.ok(params.timeoutMs <= base.timeoutMs);
      requests.push(params);
      let value = commandResult;
      if (params.cmd === 'node') {
        assert.equal(params.args[0], '-e'); assert.equal(params.args[1], REMOTE_FILE_HELPER);
        const args = JSON.parse(params.args[2]);
        let data;
        if (args.op === 'write_file') { map.set(args.path, (args.append ? map.get(args.path) ?? '' : '') + args.content); data = { written: Buffer.byteLength(args.content) }; }
        else if (args.op === 'read_file') data = { content: map.get(args.path) };
        else if (args.op === 'list_files') data = { paths: [...map.keys()] };
        value = { stdout: JSON.stringify(data), stderr: '', exitCode: 0 };
      }
      return {
        async wait() { if (hang) return new Promise(() => {}); return { exitCode: value.exitCode, durationMs: 1 }; },
        async *logs() { if (hang) await new Promise(() => {}); yield { stream: 'stdout', data: value.stdout }; yield { stream: 'stderr', data: value.stderr }; }
      };
    },
    async freezeCandidate({ signal }) { assert.ok(signal instanceof AbortSignal); frozen++; if (freezeFailure) throw Error('freeze failed'); }
  };
  return { sandbox, requests, map, frozen: () => frozen };
}

test('one-shot makes one tool-free request and parses a validated immutable bundle', async () => {
  const requests = [];
  const result = await prepareControlled({ ...base, arm: 'one-shot', sandbox: noSandbox(),
    fetchImpl: provider([response([message(JSON.stringify({ files: [server] }))])], requests) });
  assert.equal(result.state, 'completed'); assert.deepEqual(result.bundle, [server]);
  assert.equal(result.modelCalls, 1); assert.equal(result.toolCalls, 0);
  const request = requests[0].body;
  assert.deepEqual(request.tools, []); assert.equal(request.store, false);
  assert.equal(request.service_tier, 'default'); assert.deepEqual(request.reasoning, { effort: 'high' });
  assert.equal(request.max_output_tokens, 100); assert.equal(request.text.format.type, 'json_schema');
  assert.equal(request.input[0].content, base.prompt);
  assert.deepEqual(result.observedModels, ['test-model']); assert.deepEqual(result.observedServiceTiers, ['default']);
  assert.equal(result.usage.output_tokens, 20); assert.equal(result.usage.output_tokens_details.reasoning_tokens, 7);
});

test('one-shot never repairs invalid output, traversal, or provider tool calls', async () => {
  for (const output of [message('not JSON'), message(JSON.stringify({ files: [{ ...server, path: '../server.mjs' }] })),
    call('execute', { command: 'node server.mjs' })]) {
    const requests = [];
    const result = await prepareControlled({ ...base, arm: 'one-shot', sandbox: noSandbox(), fetchImpl: provider([response([output])], requests) });
    assert.equal(result.state, 'failed'); assert.equal(result.modelCalls, 1); assert.equal(result.toolCalls, 0);
    assert.equal(requests.length, 1); assert.equal(result.bundle, undefined);
  }
});

test('edit-only uses host files and has no execution path, including spoofed execute calls', async () => {
  const requests = [];
  const result = await prepareControlled({ ...base, arm: 'edit-only', sandbox: noSandbox(), fetchImpl: provider([
    response([call('list_files', {}), call('read_file', { path: 'task.md' }), call('execute', { command: 'touch /tmp/should-not-exist' })]),
    response([call('write_file', server)]), response([message('Done')])
  ], requests) });
  assert.equal(result.state, 'completed'); assert.equal(result.modelCalls, 3); assert.equal(result.toolCalls, 4);
  assert.equal(result.bundle.find(file => file.path === 'server.mjs').content, server.content);
  assert.ok(requests.every(({ body }) => body.tools.every(tool => tool.name !== 'execute')));
  assert.equal(result.events.find(event => event.type === 'tool_result' && event.name === 'execute').errorCode, 'tool_unavailable');
  assert.ok(requests[1].body.input.some(item => item.type === 'function_call_output' && item.output.includes('tool_unavailable')));
});

test('continuation replays tool calls and encrypted reasoning, preserves phase, and never logs reasoning', async () => {
  const requests = [], reasoning = { type: 'reasoning', id: 'reasoning-id', encrypted_content: 'opaque-encrypted-value',
    summary: [{ type: 'summary_text', text: 'private reasoning summary' }], content: [{ type: 'reasoning_text', text: 'private reasoning text' }] };
  const result = await prepareControlled({ ...base, arm: 'edit-only', fetchImpl: provider([
    response([reasoning, message('Editing'), call('write_file', server, 'write-id')]), response([message('Done')])
  ], requests) });
  assert.equal(result.state, 'completed');
  const replay = requests[1].body.input;
  assert.deepEqual(replay.find(item => item.type === 'reasoning'), { type: 'reasoning', id: 'reasoning-id', summary: [], encrypted_content: 'opaque-encrypted-value' });
  assert.deepEqual(replay.find(item => item.type === 'function_call'), call('write_file', server, 'write-id'));
  assert.equal(replay.find(item => item.type === 'message').phase, 'final_answer');
  assert.ok(replay.some(item => item.type === 'function_call_output' && item.call_id === 'write-id'));
  assert.doesNotMatch(JSON.stringify(result.events), /private reasoning|opaque-encrypted/);
  assert.equal(result.usage.output_tokens, 40); assert.equal(result.usage.output_tokens_details.reasoning_tokens, 14);
  assert.equal(requests[1].body.max_output_tokens, 80);
});

test('agent executes only remotely with bounded results, no credentials, and freezes before returning', async () => {
  const remote = remoteSandbox({ commandResult: { stdout: base.apiKey + 'x'.repeat(40000), stderr: 'failure', exitCode: 2 } });
  const requests = [];
  const result = await prepareControlled({ ...base, arm: 'agent', sandbox: remote.sandbox, fetchImpl: provider([
    response([call('write_file', server)]), response([call('execute', { command: 'node server.mjs' })]), response([message('Done')])
  ], requests) });
  assert.equal(result.state, 'completed'); assert.equal(result.bundle, undefined); assert.equal(result.candidateFrozen, true);
  assert.equal(remote.frozen(), 1); assert.equal(remote.requests.length, 2);
  const execute = remote.requests.find(request => request.cmd === 'sh');
  assert.deepEqual(execute.args, ['-c', 'node server.mjs']);
  assert.deepEqual(execute.env, { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/candidate' });
  assert.doesNotMatch(JSON.stringify(remote.requests), /sk-test-secret-value|OPENAI_API_KEY/);
  assert.doesNotMatch(JSON.stringify(result.events), /sk-test-secret-value/);
  const toolResult = result.events.find(event => event.type === 'tool_result' && event.name === 'execute');
  assert.equal(toolResult.errorCode, null); assert.ok(toolResult.result.length <= 12000);
  assert.equal(toolResult.exitCode, 2); assert.equal(JSON.parse(toolResult.result).exitCode, 2);
  assert.equal(JSON.parse(toolResult.result).stdoutTruncated, true);
  assert.ok(JSON.parse(toolResult.result).stdoutBytes > 40000);
  assert.equal(result.events.at(-1).type, 'candidate_frozen');
  const executeOutput = requests[2].body.input.find(item => item.type === 'function_call_output' && item.call_id === 'execute');
  assert.ok(executeOutput.output.length <= 12000);
});

test('shared model settings and public prompt are identical across arms', async () => {
  const all = [];
  for (const arm of ['one-shot', 'edit-only', 'agent']) {
    const requests = [], remote = remoteSandbox();
    const output = arm === 'one-shot' ? [message(JSON.stringify({ files: [server] }))]
      : [call('write_file', server)];
    await prepareControlled({ ...base, arm, sandbox: remote.sandbox,
      fetchImpl: provider([response(output), response([message('Done')])], requests) });
    all.push(requests[0].body);
  }
  for (const key of ['model', 'input', 'reasoning', 'service_tier', 'max_output_tokens', 'store', 'include', 'parallel_tool_calls']) {
    assert.deepEqual(all[0][key], all[1][key]); assert.deepEqual(all[1][key], all[2][key]);
  }
  assert.deepEqual(all[1].tools, all[2].tools.filter(tool => tool.name !== 'execute'));
});

test('large agent writes use bounded trusted argv chunks without splitting Unicode', async () => {
  const remote = remoteSandbox(), content = 'a'.repeat(11999) + '💻' + '\u0001'.repeat(160000);
  const result = await prepareControlled({ ...base, arm: 'agent', sandbox: remote.sandbox,
    fetchImpl: provider([response([call('write_file', { path: 'server.mjs', content })]), response([message('Done')])]) });
  assert.equal(result.state, 'completed'); assert.equal(result.toolCalls, 1);
  assert.ok(remote.requests.length > 1); assert.equal(remote.map.get('server.mjs'), content);
  assert.ok(remote.requests.every(request => request.args.every(arg => Buffer.byteLength(arg) < 128000)));
  assert.ok(remote.requests.every(request => !/[\uD800-\uDBFF]$/.test(JSON.parse(request.args[2]).content)));
});

test('invalid edits fail as tool results and cannot traverse, overwrite directories, or exceed artifact limits', async () => {
  for (const bad of [{ path: '../escape', content: 'x' }, { path: 'task.md/child', content: 'x' },
    { path: 'server.mjs', content: 'x'.repeat(2 * 1024 * 1024 + 1) }]) {
    const result = await prepareControlled({ ...base, arm: 'edit-only', sandbox: noSandbox(), fetchImpl: provider([
      response([call('write_file', bad)]), response([call('write_file', server)]), response([message('Done')])
    ]) });
    assert.equal(result.state, 'completed'); assert.equal(result.toolCalls, 2);
    assert.ok(result.events.find(event => event.type === 'tool_result' && event.call === 1).errorCode);
    assert.deepEqual(result.bundle.map(file => file.path), ['server.mjs', 'task.md']);
  }
});

test('cumulative output cap includes reasoning; next request gets only remaining budget', async () => {
  const requests = [];
  const result = await prepareControlled({ ...base, maxOutputTokens: 40, arm: 'edit-only', fetchImpl: provider([
    response([call('write_file', server)]), response([message('Done')], { usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 1 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 4 } } })
  ], requests) });
  assert.equal(result.state, 'completed'); assert.equal(requests[1].body.max_output_tokens, 20);
  assert.equal(result.usage.output_tokens, 40); assert.equal(result.usage.output_tokens_details.reasoning_tokens, 11);
  assert.equal(result.usage.input_tokens_details.cached_tokens, 1); assert.equal(result.usage.partial, false);
  const exhaustedRequests = [];
  const exhausted = await prepareControlled({ ...base, maxOutputTokens: 20, arm: 'edit-only', fetchImpl: provider([
    response([call('write_file', server)])
  ], exhaustedRequests) });
  assert.equal(exhausted.errorCode, 'model_output_budget_exceeded'); assert.equal(exhaustedRequests.length, 1);
  assert.equal(exhausted.state, 'failed'); assert.ok(exhausted.bundle.some(file => file.path === 'server.mjs'));
  const unusable = await prepareControlled({ ...base, maxOutputTokens: 30, arm: 'edit-only', fetchImpl: provider([
    response([call('write_file', server)])
  ]) });
  assert.equal(unusable.errorCode, 'model_output_budget_exceeded'); assert.equal(unusable.modelCalls, 1);
});

test('model call cap stops looping with failed-attempt telemetry retained', async () => {
  const result = await prepareControlled({ ...base, maxModelCalls: 1, arm: 'edit-only', fetchImpl: provider([
    response([call('read_file', { path: 'missing.mjs' })])
  ]) });
  assert.equal(result.errorCode, 'model_call_budget_exceeded'); assert.equal(result.modelCalls, 1); assert.equal(result.toolCalls, 1);
  assert.equal(result.events.find(event => event.type === 'tool_result').errorCode, 'candidate_file_missing');
});

test('missing usage, over-budget usage, incomplete responses, provenance mismatch and refusals fail closed', async () => {
  const cases = [
    [{ usage: null }, 'missing_model_usage'],
    [{ usage: { input_tokens: 1, output_tokens: 101 } }, 'model_output_budget_exceeded'],
    [{ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, 'model_output_budget_exceeded'],
    [{ model: 'substituted-model' }, 'model_provenance_mismatch'],
    [{ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No' }] }] }, 'model_refusal']
  ];
  for (const [extra, expected] of cases) {
    const result = await prepareControlled({ ...base, arm: 'one-shot', fetchImpl: provider([response([message(JSON.stringify({ files: [server] }))], extra)]) });
    assert.equal(result.state, 'failed'); assert.equal(result.errorCode, expected); assert.equal(result.bundle, undefined);
    assert.equal(result.modelCalls, 1); assert.ok(result.events.some(event => event.type === 'preparation_error'));
    if (extra.model) assert.deepEqual(result.observedModels, [extra.model]);
  }
});

test('documented alias snapshot is retained rather than silently substituted', async () => {
  const result = await prepareControlled({ ...base, arm: 'one-shot', fetchImpl: provider([
    response([message(JSON.stringify({ files: [server] }))], { model: base.model + '-2026-10-01' })
  ]) });
  assert.equal(result.state, 'completed'); assert.equal(result.model, base.model);
  assert.deepEqual(result.observedModels, ['test-model-2026-10-01']);
});

test('provider errors and transport failures keep model-attempt events without leaking errors', async () => {
  for (const fetchImpl of [async () => ({ ok: false, status: 429 }), async () => { throw Error(base.apiKey); }]) {
    const result = await prepareControlled({ ...base, arm: 'one-shot', fetchImpl });
    assert.equal(result.state, 'failed'); assert.equal(result.modelCalls, 1);
    assert.ok(result.events.some(event => event.type === 'model_error'));
    assert.doesNotMatch(JSON.stringify(result), /sk-test-secret-value/);
  }
});

test('deadline aborts host provider requests and pending remote commands, then freezes candidate', async () => {
  let requestSignal;
  const timeout = await prepareControlled({ ...base, timeoutMs: 20, arm: 'one-shot', fetchImpl: async (_, options) => {
    requestSignal = options.signal; return new Promise(() => {});
  } });
  assert.equal(timeout.errorCode, 'prepare_timeout'); assert.equal(requestSignal.aborted, true);
  assert.equal(timeout.usage.partial, true);
  const remote = remoteSandbox({ hang: true });
  const result = await prepareControlled({ ...base, timeoutMs: 20, arm: 'agent', sandbox: remote.sandbox,
    fetchImpl: provider([response([call('execute', { command: 'sleep 9999' })])]) });
  assert.equal(result.errorCode, 'prepare_timeout'); assert.equal(remote.requests[0].signal.aborted, true);
  assert.equal(remote.frozen(), 1); assert.equal(result.candidateFrozen, true);
  assert.ok(result.events.some(event => event.type === 'tool_result' && event.errorCode === 'prepare_timeout'));
});

test('failed edit-only model requests retain runnable checkpoint and mark usage partial', async () => {
  const result = await prepareControlled({ ...base, arm: 'edit-only', fetchImpl: provider([
    response([call('write_file', server)]), Error('transport lost')
  ]) });
  assert.equal(result.state, 'failed'); assert.equal(result.errorCode, 'model_transport_failed');
  assert.ok(result.bundle.some(file => file.path === 'server.mjs'));
  assert.equal(result.usage.output_tokens, 20); assert.equal(result.usage.partial, true); assert.equal(result.modelCalls, 2);
});

test('external cancellation freezes agent and distinguishes caller abort', async () => {
  const controller = new AbortController(), remote = remoteSandbox(); controller.abort();
  const result = await prepareControlled({ ...base, arm: 'agent', sandbox: remote.sandbox, signal: controller.signal,
    fetchImpl: async () => assert.fail('already aborted') });
  assert.equal(result.errorCode, 'prepare_aborted'); assert.equal(result.modelCalls, 0); assert.equal(remote.frozen(), 1);
});

test('agent requires a trusted freeze hook; failed freeze prevents export even after model completion', async () => {
  const missing = await prepareControlled({ ...base, arm: 'agent', sandbox: { runCommand() {} }, fetchImpl: async () => assert.fail('invalid adapter') });
  assert.equal(missing.errorCode, 'invalid_sandbox_adapter'); assert.equal(missing.modelCalls, 0);
  const remote = remoteSandbox({ freezeFailure: true });
  const result = await prepareControlled({ ...base, arm: 'agent', sandbox: remote.sandbox,
    fetchImpl: provider([response([message('Done')])]) });
  assert.equal(result.state, 'failed'); assert.equal(result.errorCode, 'preparation_infrastructure_failed');
  assert.equal(result.candidateFrozen, false); assert.equal(result.bundle, undefined);
});
