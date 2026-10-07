import { createHash } from 'node:crypto';
import { validateBundle } from '../lib.mjs';

// Responses API: https://developers.openai.com/api/docs/guides/function-calling
// and https://developers.openai.com/api/docs/guides/reasoning. No SDK, guest
// model broker, retries, model substitution, or local candidate execution.
const MAX_BYTES = 2 * 1024 * 1024, MAX_FILES = 100, MAX_RESULT = 12000, MAX_READ = 8000;
const ARMS = ['one-shot', 'edit-only', 'agent'];
const hash = value => createHash('sha256').update(value).digest('hex');
class ControlledError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new ControlledError(code); };
function safePath(path) {
  if (typeof path !== 'string' || path.length > 500 || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(path)
    || path.split('/').some(p => !p || p === '.' || p === '..' || p === 'node_modules')) fail('invalid_candidate_path');
  return path;
}
function filesMap(files) {
  if (!Array.isArray(files) || files.length > MAX_FILES) fail('invalid_candidate_bundle');
  const map = new Map(); let bytes = 0;
  for (const file of files) {
    const path = safePath(file?.path);
    if (typeof file.content !== 'string' || map.has(path)) fail('invalid_candidate_bundle');
    bytes += Buffer.byteLength(file.content); map.set(path, file.content);
  }
  if (bytes > MAX_BYTES) fail('candidate_artifact_limit');
  for (const path of map.keys()) for (const parent of map.keys()) {
    if (path.startsWith(parent + '/')) fail('invalid_candidate_bundle');
  }
  return map;
}
function writeMap(map, path, content) {
  if (typeof content !== 'string') fail('invalid_tool_arguments');
  const next = filesMap([...map].filter(([p]) => p !== path).map(([path, content]) => ({ path, content })).concat({ path, content }));
  map.clear(); for (const [p, text] of next) map.set(p, text);
}
const bundleFrom = map => validateBundle([...map].sort(([a], [b]) => a.localeCompare(b)).map(([path, content]) => ({ path, content })));
const objectSchema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const string = { type: 'string' };
const functionTool = (name, description, properties) => ({ type: 'function', name, description, strict: true, parameters: objectSchema(properties) });
const FILE_TOOLS = [
  functionTool('list_files', 'List relative candidate file paths.', {}),
  functionTool('read_file', 'Read a UTF-8 candidate file. Use only relative paths.', { path: string }),
  functionTool('write_file', 'Replace a UTF-8 candidate file, creating parent directories. Use only relative paths.', { path: string, content: string })
];
const EXECUTE = functionTool('execute', 'Execute a shell command in /candidate in the isolated remote sandbox. Network access is disabled. Return bounded stdout, stderr, and exitCode.', { command: string });
const INSTRUCTIONS = {
  'one-shot': 'Implement the public task. You have one completion, no tools, execution, feedback, or repair. Return only a JSON object {"files":[{"path":"server.mjs","content":"..."}]} containing all candidate files. Paths must be relative. Include server.mjs; use only the Node.js standard library.',
  'edit-only': 'Implement the public task by using list_files, read_file, and write_file. Files begin with the supplied public task files. You may inspect and edit text but cannot execute code or commands. Include server.mjs; use only the Node.js standard library. When finished, reply briefly without tools.',
  agent: 'Implement the public task by using list_files, read_file, and write_file. Files begin with the supplied public task files. You may additionally use execute to run code or commands in the isolated remote /candidate workspace with network access disabled. Include server.mjs; use only the Node.js standard library. When finished, reply briefly without tools.'
};

// This fixed helper is used ONLY by the agent arm and ONLY remotely as the
// candidate user. Model strings are JSON data in argv, never helper source.
// File reads/writes reject symlinks, non-files, traversal and oversized trees.
// Parent must freeze every candidate descendant before trusted root export;
// filesystem validation alone cannot make an arbitrary executing guest inert.
export const REMOTE_FILE_HELPER = String.raw`
const fs = require('node:fs/promises'), constants = require('node:fs').constants;
const request = JSON.parse(process.argv[1]), root = '/candidate', max = 2 * 1024 * 1024;
async function parent(path, create) {
  let current = root;
  const rootStat = await fs.lstat(root); if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw Error('unsafe root');
  const pieces = path.split('/');
  for (const piece of pieces.slice(0, -1)) {
    current += '/' + piece;
    if (create) { try { await fs.mkdir(current); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
    const stat = await fs.lstat(current); if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('unsafe directory');
  }
  return root + '/' + path;
}
async function list() {
  const paths = []; let size = 0;
  async function walk(dir, prefix) {
    for (const entry of (await fs.readdir(dir)).sort()) {
      const path = dir + '/' + entry, relative = prefix + entry, stat = await fs.lstat(path);
      if (stat.isSymbolicLink()) throw Error('symlink');
      if (stat.isDirectory()) await walk(path, relative + '/');
      else if (stat.isFile()) { size += stat.size; paths.push(relative); if (paths.length > 100 || size > max) throw Error('artifact limit'); }
      else throw Error('non-file');
    }
  }
  const rootStat = await fs.lstat(root); if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw Error('unsafe root');
  await walk(root, ''); return { paths, size };
}
(async () => {
  let result;
  if (request.op === 'list_files') result = { paths: (await list()).paths };
  else if (request.op === 'read_file') {
    const path = await parent(request.path, false), fd = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { const stat = await fd.stat(); if (!stat.isFile() || stat.size > max) throw Error('artifact limit'); const text = await fd.readFile('utf8'); result = { content: text.slice(0, 8000), truncated: text.length > 8000 }; }
    finally { await fd.close(); }
  } else if (request.op === 'write_file') {
    const path = await parent(request.path, true);
    let oldBytes = 0, exists = false;
    try { const stat = await fs.lstat(path); if (!stat.isFile() || stat.isSymbolicLink()) throw Error('unsafe file'); oldBytes = stat.size; exists = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const scan = await list(), writeBytes = request.append ? Buffer.byteLength(request.content) : request.expectedBytes;
    if ((!exists && scan.paths.length >= 100) || scan.size - (request.append ? 0 : oldBytes) + writeBytes > max) throw Error('artifact limit');
    const fd = await fs.open(path, constants.O_WRONLY | constants.O_CREAT | (request.append ? constants.O_APPEND : constants.O_TRUNC) | constants.O_NOFOLLOW, 0o600);
    try { await fd.writeFile(request.content, 'utf8'); } finally { await fd.close(); }
    await list(); result = { written: Buffer.byteLength(request.content) };
  } else throw Error('unknown operation');
  process.stdout.write(JSON.stringify(result));
})().catch(() => { process.stderr.write('candidate file operation failed'); process.exitCode = 1; });
`;

function abortable(operation, signal) {
  if (signal.aborted) return Promise.reject(new ControlledError('prepare_timeout'));
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ControlledError('prepare_timeout'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(operation).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
function replayItem(item) {
  if (item.type === 'reasoning') return { type: 'reasoning', ...(item.id ? { id: item.id } : {}), summary: [],
    ...(typeof item.encrypted_content === 'string' ? { encrypted_content: item.encrypted_content } : {}) };
  if (item.type === 'function_call') return { type: 'function_call', ...(item.id ? { id: item.id } : {}),
    call_id: item.call_id, name: item.name, arguments: item.arguments, ...(item.status ? { status: item.status } : {}) };
  if (item.type === 'message') return { type: 'message', role: 'assistant', content: item.content,
    ...(item.id ? { id: item.id } : {}), ...(item.status ? { status: item.status } : {}), ...(item.phase ? { phase: item.phase } : {}) };
  fail('unsupported_model_output');
}
function provenanceMatches(requested, actual) {
  return actual === requested || (typeof actual === 'string' && actual.startsWith(requested + '-')
    && /^\d{4}-\d{2}-\d{2}$/.test(actual.slice(requested.length + 1)));
}
function modelText(output) {
  if (output.some(item => item.type === 'message' && item.content?.some(part => part.type === 'refusal'))) fail('model_refusal');
  return output.filter(item => item.type === 'message').flatMap(item => item.content ?? [])
    .filter(part => part.type === 'output_text').map(part => part.text).join('');
}
function addUsage(total, response, remaining) {
  const u = response.usage, detail = u?.output_tokens_details?.reasoning_tokens ?? 0,
    cached = u?.input_tokens_details?.cached_tokens ?? 0;
  if (!u || ![u.input_tokens, u.output_tokens, detail, cached].every(n => Number.isSafeInteger(n) && n >= 0)
    || detail > u.output_tokens || cached > u.input_tokens) { total.partial = true; fail('missing_model_usage'); }
  total.input_tokens += u.input_tokens; total.output_tokens += u.output_tokens;
  total.input_tokens_details.cached_tokens += cached;
  total.output_tokens_details.reasoning_tokens += detail;
  total.total_tokens = total.input_tokens + total.output_tokens;
  if (u.output_tokens > remaining) fail('model_output_budget_exceeded');
}

/**
 * Same-provider controlled arms. initialFiles must be the SAME public files for
 * every arm, uploaded by the caller to the agent's otherwise empty /candidate.
 * sandbox is a trusted adapter around a Vercel SandboxUser (UID 65534):
 *   runCommand(params) -> native detached Command (wait/logs/kill),
 *   freezeCandidate({signal}) -> halt ALL candidate descendants, revoke writes.
 * Guest must have deny-all egress, no host credentials and no verifier files.
 * freezeCandidate runs even after abort and must confirm quiescence before
 * resolving. Failure means preparation_infrastructure_failed and NO export.
 * On success the agent's root-owned export is the caller's responsibility;
 * one-shot/edit-only return their immutable host bundle without any execution.
 * Failed edit-only turns also return a valid runnable checkpoint when present;
 * callers must retain failed state and grade that artifact only diagnostically.
 * usage.partial means one or more model requests lack complete token telemetry.
 */
export async function prepareControlled({ sandbox, prompt, model, arm, reasoningEffort = 'medium', timeoutMs = 240000,
  maxOutputTokens = 32000, maxModelCalls = 80, initialFiles = [], signal, apiKey = process.env.OPENAI_API_KEY,
  fetchImpl = globalThis.fetch, onEvent } = {}) {
  const started = Date.now(), controller = new AbortController();
  const result = { state: 'failed', errorCode: null, model, observedModels: [], observedServiceTiers: [],
    usage: { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0, partial: false },
    toolCalls: 0, modelCalls: 0, durationMs: 0, events: [] };
  const safe = value => String(value).replaceAll(apiKey || '\u0000', '[REDACTED]')
    .replace(/\b(?:sk|vk|vcp)_[a-zA-Z0-9_-]{10,}|\bsk-[a-zA-Z0-9_-]{10,}|Bearer\s+[^\s"']+/gi, '[REDACTED]').slice(0, MAX_RESULT);
  const sanitize = value => typeof value === 'string' ? safe(value) : Array.isArray(value) ? value.map(sanitize)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, value]) => [key, sanitize(value)])) : value;
  function boundedJson(value) {
    const sanitized = sanitize(value);
    let encoded = JSON.stringify(sanitized);
    // Keep execution status and truncation metadata structured even for noisy
    // commands; a preview must not hide nonzero exitCode behind stdout text.
    if (encoded.length > MAX_RESULT && typeof sanitized?.stdout === 'string') {
      let chars = 4000;
      while (encoded.length > MAX_RESULT && chars >= 125) {
        for (const key of ['stdout', 'stderr']) {
          if (sanitized[key].length > chars) { sanitized[key] = sanitized[key].slice(0, chars); sanitized[key + 'Truncated'] = true; }
        }
        encoded = JSON.stringify(sanitized); chars = Math.floor(chars / 2);
      }
    }
    return encoded.length <= MAX_RESULT ? encoded : JSON.stringify({ truncated: true, preview: encoded.slice(0, 1800) });
  }
  const emit = event => {
    const entry = sanitize({ ...event, elapsedMs: Date.now() - started });
    // Events deliberately exclude model output and reasoning; tool data is bounded.
    if (result.events.length < 2000) result.events.push(entry);
    try { onEvent?.(entry); } catch { /* Observers cannot alter generation. */ }
  };
  let timer, freezeNeeded = false, map;
  const abort = () => controller.abort();
  const remainingMs = () => {
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) { controller.abort(); fail('prepare_timeout'); }
    return remaining;
  };
  async function command(params, outputLimit = MAX_RESULT) {
    const run = await abortable(() => sandbox.runCommand({ ...params, cwd: '/candidate', detached: true,
      timeoutMs: remainingMs(), signal: controller.signal }), controller.signal);
    let stdout = '', stderr = '', stdoutBytes = 0, stderrBytes = 0;
    if (typeof run.logs !== 'function' || typeof run.wait !== 'function') fail('invalid_sandbox_adapter');
    const output = abortable(async () => {
      for await (const line of run.logs({ signal: controller.signal })) {
        if (line.stream === 'stdout') { stdoutBytes += Buffer.byteLength(String(line.data)); stdout = (stdout + String(line.data).slice(0, outputLimit)).slice(0, outputLimit); }
        else if (line.stream === 'stderr') { stderrBytes += Buffer.byteLength(String(line.data)); stderr = (stderr + String(line.data).slice(0, outputLimit)).slice(0, outputLimit); }
      }
    }, controller.signal);
    const [finished] = await Promise.all([abortable(() => run.wait({ signal: controller.signal }), controller.signal), output]);
    return { exitCode: finished.exitCode, stdout, stderr, stdoutBytes, stderrBytes,
      stdoutTruncated: stdoutBytes > Buffer.byteLength(stdout), stderrTruncated: stderrBytes > Buffer.byteLength(stderr),
      ...(Number.isFinite(finished.durationMs) ? { durationMs: finished.durationMs } : {}) };
  }
  async function fileOperation(op, args, map) {
    if (arm !== 'agent') {
      if (op === 'list_files') return { paths: [...map.keys()].sort() };
      if (op === 'read_file') {
        if (!map.has(args.path)) fail('candidate_file_missing');
        return { content: map.get(args.path).slice(0, MAX_READ), truncated: map.get(args.path).length > MAX_READ };
      }
      writeMap(map, args.path, args.content); return { written: Buffer.byteLength(args.content) };
    }
    async function remoteOperation(request) {
      const remote = await command({ cmd: 'node', args: ['-e', REMOTE_FILE_HELPER, JSON.stringify(request)] }, 64000);
      if (remote.exitCode !== 0) fail('candidate_file_operation_failed');
      try { return JSON.parse(remote.stdout); } catch { fail('candidate_file_operation_failed'); }
    }
    if (op !== 'write_file') return remoteOperation({ op, ...args });
    // Linux limits each exec argument independently. Keep even JSON-escaped
    // chunks below that bound, without splitting a UTF-16 surrogate pair.
    let position = 0, append = false;
    do {
      let end = Math.min(args.content.length, position + 12000);
      if (end < args.content.length && /[\uD800-\uDBFF]/.test(args.content[end - 1])) end--;
      await remoteOperation({ op, path: args.path, content: args.content.slice(position, end), append,
        expectedBytes: Buffer.byteLength(args.content) });
      position = end; append = true;
    } while (position < args.content.length);
    return { written: Buffer.byteLength(args.content) };
  }
  try {
    if (!ARMS.includes(arm) || typeof prompt !== 'string' || !prompt || typeof model !== 'string' || !model
      || typeof reasoningEffort !== 'string' || !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(reasoningEffort)
      || ![timeoutMs, maxOutputTokens, maxModelCalls].every(n => Number.isSafeInteger(n) && n > 0)) fail('invalid_request');
    if (!apiKey) fail('missing_model_credentials');
    map = filesMap(initialFiles);
    if (arm === 'agent') {
      if (!sandbox || typeof sandbox.runCommand !== 'function' || typeof sandbox.freezeCandidate !== 'function') fail('invalid_sandbox_adapter');
      freezeNeeded = true;
    }
    timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    // Public task instruction is byte-identical across arms. The initial file
    // manifest is also identical; only the separate arm instructions differ.
    const input = [{ role: 'user', content: prompt }];
    if (initialFiles.length) input.push({ role: 'user', content: 'Initial public files:\n' + JSON.stringify(initialFiles) });
    const tools = arm === 'one-shot' ? [] : arm === 'agent' ? [...FILE_TOOLS, EXECUTE] : FILE_TOOLS;
    for (;;) {
      remainingMs();
      if (controller.signal.aborted) fail(signal?.aborted ? 'prepare_aborted' : 'prepare_timeout');
      if (result.modelCalls >= maxModelCalls) fail('model_call_budget_exceeded');
      const remaining = maxOutputTokens - result.usage.output_tokens;
      // The API's minimum request allocation is 16 output tokens. Never round
      // upward: that would breach the cumulative cap. A smaller remainder is
      // unusable budget and terminates the attempt with its checkpoint intact.
      if (remaining < 16) fail('model_output_budget_exceeded');
      const body = { model, instructions: INSTRUCTIONS[arm], input, tools, store: false, service_tier: 'default',
        reasoning: { effort: reasoningEffort }, include: ['reasoning.encrypted_content'], max_output_tokens: remaining,
        parallel_tool_calls: false,
        ...(arm === 'one-shot' ? { text: { format: { type: 'json_schema', name: 'candidate_bundle', strict: true,
          schema: objectSchema({ files: { type: 'array', items: objectSchema({ path: string, content: string }) } }) } } } : {}) };
      result.modelCalls++; emit({ type: 'model_call', call: result.modelCalls, model, maxOutputTokens: remaining });
      let response;
      try {
        const http = await abortable(() => fetchImpl('https://api.openai.com/v1/responses', {
          method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify(body), signal: controller.signal }), controller.signal);
        if (!http.ok) { emit({ type: 'model_error', call: result.modelCalls, status: http.status }); fail('model_api_error'); }
        response = await abortable(() => http.json(), controller.signal);
      } catch (error) {
        result.usage.partial = true;
        emit({ type: 'model_error', call: result.modelCalls, errorCode: controller.signal.aborted ? 'prepare_timeout' : error.code ?? 'model_transport_failed' });
        throw error instanceof ControlledError ? error : new ControlledError('model_transport_failed');
      }
      if (typeof response.model === 'string' && !result.observedModels.includes(response.model)) result.observedModels.push(response.model);
      if (typeof response.service_tier === 'string' && !result.observedServiceTiers.includes(response.service_tier)) result.observedServiceTiers.push(response.service_tier);
      addUsage(result.usage, response, remaining);
      emit({ type: 'model_result', call: result.modelCalls, model: response.model, status: response.status,
        serviceTier: response.service_tier ?? null, usage: { input_tokens: response.usage.input_tokens,
          output_tokens: response.usage.output_tokens, reasoning_tokens: response.usage.output_tokens_details?.reasoning_tokens ?? 0 } });
      remainingMs();
      if (!provenanceMatches(model, response.model)) fail('model_provenance_mismatch');
      if (response.status !== 'completed') fail(response.incomplete_details?.reason === 'max_output_tokens' ? 'model_output_budget_exceeded' : 'model_turn_failed');
      if (!Array.isArray(response.output)) fail('unsupported_model_output');
      const calls = response.output.filter(item => item.type === 'function_call');
      if (arm === 'one-shot') {
        if (calls.length || response.output.some(item => !['message', 'reasoning'].includes(item.type))) fail('one_shot_tool_call');
        let parsed; try { parsed = JSON.parse(modelText(response.output)); } catch (error) {
          if (error instanceof ControlledError) throw error; fail('invalid_candidate_bundle');
        }
        try { result.bundle = bundleFrom(filesMap(parsed.files)); } catch { fail('invalid_candidate_bundle'); }
        result.state = 'completed'; break;
      }
      input.push(...response.output.map(replayItem));
      modelText(response.output); // Refusal is terminal, never disguised as completion.
      if (!calls.length) {
        if (arm === 'edit-only') {
          try { result.bundle = bundleFrom(map); } catch { fail('invalid_candidate_bundle'); }
        }
        result.state = 'completed'; break;
      }
      if (calls.length > 16 || result.toolCalls + calls.length > 400) fail('tool_call_budget_exceeded');
      for (const call of calls) {
        result.toolCalls++; const toolStarted = Date.now();
        let args, toolResult, errorCode = null;
        try { args = JSON.parse(call.arguments); } catch { errorCode = 'invalid_tool_arguments'; }
        const metadata = { type: 'tool_call', call: result.toolCalls, callId: safe(call.call_id), name: safe(call.name),
          arguments: args && typeof args === 'object' ? { ...(typeof args.path === 'string' ? { path: safe(args.path) } : {}),
            ...(typeof args.command === 'string' ? { command: safe(args.command) } : {}),
            ...(typeof args.content === 'string' ? { contentBytes: Buffer.byteLength(args.content), contentSha256: hash(args.content) } : {}) } : null };
        emit(metadata);
        try {
          if (errorCode || !args || Array.isArray(args) || typeof args !== 'object') fail('invalid_tool_arguments');
          if (!tools.some(t => t.name === call.name)) fail('tool_unavailable');
          const required = tools.find(t => t.name === call.name).parameters.required;
          if (Object.keys(args).length !== required.length || required.some(key => !Object.hasOwn(args, key))) fail('invalid_tool_arguments');
          if (call.name === 'execute') {
            if (typeof args.command !== 'string' || args.command.length > 16000 || !args.command) fail('invalid_tool_arguments');
            toolResult = await command({ cmd: 'sh', args: ['-c', args.command], env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/candidate' } });
          } else {
            if (call.name !== 'list_files') safePath(args.path);
            if (call.name === 'write_file' && (typeof args.content !== 'string' || Buffer.byteLength(args.content) > MAX_BYTES)) fail('candidate_artifact_limit');
            toolResult = await fileOperation(call.name, args, map);
          }
        } catch (error) { errorCode = error.code ?? 'tool_execution_failed'; toolResult = { error: errorCode }; }
        const bounded = boundedJson(toolResult);
        emit({ type: 'tool_result', call: result.toolCalls, callId: safe(call.call_id), name: safe(call.name),
          durationMs: Date.now() - toolStarted, errorCode,
          ...(Number.isInteger(toolResult.exitCode) ? { exitCode: toolResult.exitCode } : {}), result: bounded });
        input.push({ type: 'function_call_output', call_id: call.call_id, output: bounded });
        if (controller.signal.aborted) fail(signal?.aborted ? 'prepare_aborted' : 'prepare_timeout');
      }
    }
  } catch (error) {
    result.state = 'failed'; delete result.bundle;
    result.errorCode = controller.signal.aborted ? (signal?.aborted ? 'prepare_aborted' : 'prepare_timeout') : error.code ?? 'model_turn_failed';
    emit({ type: 'preparation_error', errorCode: result.errorCode });
    // A failed edit-only turn may still have produced a runnable checkpoint.
    // Preserve that artifact while retaining the failed state/error telemetry.
    if (arm === 'edit-only' && map) { try { result.bundle = bundleFrom(map); } catch {} }
  } finally {
    clearTimeout(timer); controller.abort(); signal?.removeEventListener('abort', abort);
    if (freezeNeeded) {
      const freezeController = new AbortController(), freezeTimer = setTimeout(() => freezeController.abort(), 15000);
      try {
        await abortable(() => sandbox.freezeCandidate({ signal: freezeController.signal }), freezeController.signal);
        result.candidateFrozen = true; emit({ type: 'candidate_frozen' });
      } catch {
        result.state = 'failed'; result.errorCode = 'preparation_infrastructure_failed'; result.candidateFrozen = false;
        emit({ type: 'freeze_error', errorCode: result.errorCode });
      } finally { clearTimeout(freezeTimer); }
    }
    result.durationMs = Date.now() - started;
  }
  return result;
}
