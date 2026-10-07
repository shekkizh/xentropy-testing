import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const SECRET_FIELD = /^(?:authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|private[-_]?key|token|secret|credential)$|(?:^|[-_.])(?:authorization|api[-_]?key|token|secret|password|credential)$/i;
const SECRET_ENV = /(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)$/i;
const SECRET_SHAPE = /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._~-]+)\b|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g;
const SECRET_ASSIGNMENT = /((?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password)\s*[=:]\s*["']?)([^\s"',;{}]+)/gi;

// Retain event structure and full observed content; replace secrets, never truncate.
export function sanitizeTrace(value, env = process.env, stats = { redactions: 0 }) {
  const secrets = [...new Set(Object.entries(env).filter(([key, val]) => SECRET_ENV.test(key) && typeof val === 'string' && val.length)
    .map(([, val]) => val))].sort((a, b) => b.length - a.length);
  const rangesIn = text => {
    const ranges = [];
    for (const secret of secrets) {
      let start = text.indexOf(secret);
      while (start !== -1) { ranges.push([start, start + secret.length]); start = text.indexOf(secret, start + secret.length); }
    }
    for (const match of text.matchAll(SECRET_SHAPE)) ranges.push([match.index, match.index + match[0].length]);
    for (const match of text.matchAll(SECRET_ASSIGNMENT)) {
      if (match[2] !== '[REDACTED]') ranges.push([match.index + match[1].length, match.index + match[0].length]);
    }
    const merged = [];
    for (const range of ranges.sort((a, b) => a[0] - b[0])) {
      const previous = merged.at(-1);
      if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
      else merged.push([...range]);
    }
    return merged;
  };
  const replaceRanges = (text, ranges) => {
    let result = '', cursor = 0;
    for (const [start, end] of ranges) { result += text.slice(cursor, start) + '[REDACTED]'; cursor = end; }
    return result + text.slice(cursor);
  };
  const redact = text => { const ranges = rangesIn(text); stats.redactions += ranges.length; return replaceRanges(text, ranges); };
  // Credentials may straddle streaming records. Redact the overlapping portion
  // of each delta, preserving the original event boundaries and surrounding text.
  const redactDeltas = array => {
    const copied = array.map(event => event?.data && typeof event.data === 'object' ? { ...event, data: { ...event.data } } : event);
    const groups = new Map();
    const flush = key => {
      const group = groups.get(key);
      if (!group) return;
      const ranges = rangesIn(group.map(item => item.data[item.field]).join(''));
      stats.redactions += ranges.length;
      let offset = 0;
      for (const item of group) {
        const text = item.data[item.field];
        const overlaps = ranges.filter(([start, end]) => start < offset + text.length && end > offset)
          .map(([start, end]) => [Math.max(0, start - offset), Math.min(text.length, end - offset)]);
        item.data[item.field] = replaceRanges(text, overlaps);
        offset += text.length;
      }
      groups.delete(key);
    };
    for (const event of copied) {
      const data = event?.data;
      if (!data) continue;
      const kind = event.type === 'reasoning.appended' || event.type === 'reasoning.completed' ? 'reasoning' : 'message';
      const key = `${data.turnId ?? ''}:${data.stepIndex ?? ''}:${kind}`;
      const field = { 'message.appended': 'messageDelta', 'reasoning.appended': 'reasoningDelta', 'action.input.appended': 'inputTextDelta' }[event.type];
      if (field && typeof data[field] === 'string') {
        const stream = event.type === 'action.input.appended' ? `tool:${data.callId}` : key;
        const group = groups.get(stream) ?? [];
        group.push({ data, field }); groups.set(stream, group);
      } else if (event.type === 'message.completed' || event.type === 'reasoning.completed') flush(key);
    }
    for (const key of groups.keys()) flush(key);
    return copied;
  };
  const visit = input => {
    if (typeof input === 'string') return redact(input);
    if (Array.isArray(input)) return redactDeltas(input).map(visit);
    if (!input || typeof input !== 'object') return input;
    return Object.fromEntries(Object.entries(input).map(([key, item]) => {
      if (SECRET_FIELD.test(key)) { if (item !== '[REDACTED]') stats.redactions++; return [key, '[REDACTED]']; }
      // OTLP encodes attribute names separately from their values.
      if (key === 'value' && typeof input.key === 'string' && SECRET_FIELD.test(input.key)) {
        if (item?.stringValue !== '[REDACTED]') stats.redactions++;
        return [key, { stringValue: '[REDACTED]' }];
      }
      return [redact(key), visit(item)];
    }));
  };
  return visit(value);
}

const textOf = value => typeof value === 'string' ? value : JSON.stringify(value ?? null);

/** Derive reader events while keeping every original stream event separately. */
export function viewerEvents({ events = [], prompt, turn, model, errorCode }) {
  const output = [];
  const pending = new Map();
  const calls = new Map();
  const represented = new Set();
  const add = (index, entry, sourceEvents = [index]) => {
    output.push({ ...entry, sourceEvents, _index: index });
    sourceEvents.forEach(source => represented.add(source));
  };
  add(-2, { role: 'system', content: `Recorded eve benchmark stream · model ${model ?? 'unrecorded'}. This is a derived reading view; events.jsonl retains all sanitized source events.` }, []);
  if (prompt && !events.some(event => event.type === 'message.received')) add(-1, { role: 'user', content: prompt, source: 'benchmark-request' }, []);
  for (const [index, event] of events.entries()) {
    const data = event.data ?? {};
    const timestamp = typeof event.timestamp === 'string' ? event.timestamp : undefined;
    const common = { ...(timestamp ? { timestamp } : {}), sequence: data.sequence, turnId: data.turnId, stepIndex: data.stepIndex };
    const kind = event.type?.startsWith('reasoning.') ? 'thinking' : 'assistant';
    const group = `${data.turnId ?? ''}:${data.stepIndex ?? ''}:${kind}`;
    if (event.type === 'message.appended' || event.type === 'reasoning.appended') {
      const block = pending.get(group) ?? { text: '', sources: [], common, kind };
      block.text += data.messageDelta ?? data.reasoningDelta ?? '';
      block.sources.push(index);
      pending.set(group, block);
    } else if (event.type === 'message.completed' || event.type === 'reasoning.completed') {
      const block = pending.get(group);
      const content = data.message ?? data.reasoning ?? block?.text;
      if (typeof content === 'string' && content.length) add(index, { ...common,
        ...(kind === 'thinking' ? { type: 'thinking', text: content } : { role: 'assistant', content }) }, [...(block?.sources ?? []), index]);
      pending.delete(group);
    } else if (event.type === 'message.received') {
      add(index, { ...common, role: 'user', content: data.message ?? textOf(data.parts) });
    } else if (event.type === 'actions.requested') {
      for (const action of data.actions ?? []) {
        if (action.kind !== 'tool-call') continue;
        calls.set(action.callId, action.toolName);
        add(index, { ...common, role: 'assistant', tool_calls: [{ id: action.callId,
          function: { name: action.toolName, arguments: textOf(action.input) } }] });
      }
    } else if (event.type === 'action.result' && data.result?.kind === 'tool-result') {
      const result = data.result;
      add(index, { ...common, role: 'tool', tool_call_id: result.callId,
        name: result.toolName ?? calls.get(result.callId) ?? 'tool',
        content: textOf(result.output), is_error: result.isError === true || ['failed', 'rejected'].includes(data.status) });
    } else if (event.type === 'result.completed') {
      add(index, { ...common, role: 'assistant', content: textOf(data.result), structured: true });
    } else if (['turn.failed', 'session.failed', 'step.failed'].includes(event.type)) {
      add(index, { ...common, type: 'error', text: data.message ?? data.code ?? event.type });
    }
    // All other events remain visible as metadata, with their full source in events.jsonl.
    if (!represented.has(index) && !['message.appended', 'reasoning.appended'].includes(event.type)) {
      add(index, { ...common, role: 'system', content: `${event.type ?? 'unknown'}\n${textOf(data)}` });
    }
  }
  for (const block of pending.values()) {
    if (block.text) add(block.sources.at(-1), { ...block.common, incomplete: true,
      ...(block.kind === 'thinking' ? { type: 'thinking', text: block.text } : { role: 'assistant', content: block.text }) }, block.sources);
  }
  if (turn?.message && !output.some(entry => entry.role === 'assistant' && entry.content === turn.message)) {
    add(events.length, { role: 'assistant', content: turn.message, source: 'eval-turn-summary' }, []);
  }
  if (errorCode) add(events.length + 1, { type: 'error', text: `Recorded outcome: ${errorCode}` }, []);
  return output.sort((a, b) => a._index - b._index).map(({ _index, ...entry }) => entry);
}

const jsonl = values => values.map(value => JSON.stringify(value)).join('\n') + (values.length ? '\n' : '');
async function atomicWrite(path, contents) {
  await writeFile(`${path}.tmp`, contents, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}
async function fileEntry(directory, file, kind) {
  const bytes = await readFile(join(directory, file));
  return { file, kind, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function writeTraceEvidence(directory, observation, env = process.env) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stats = { redactions: Number.isSafeInteger(observation.traceRedactions) ? observation.traceRedactions : 0 };
  const sanitized = sanitizeTrace(observation, env, stats);
  sanitized.traceRedactions = stats.redactions;
  // One atomic snapshot is the recovery boundary if the launcher kills between file writes.
  await atomicWrite(join(directory, 'capture.json'), `${JSON.stringify(sanitized)}\n`);
  const events = sanitized.events ?? [];
  const viewer = viewerEvents(sanitized);
  await atomicWrite(join(directory, 'events.jsonl'), jsonl(events));
  await atomicWrite(join(directory, 'viewer.jsonl'), jsonl(viewer));
  const manifest = {
    format: 'xentropy-eve-traces', version: 1, model: sanitized.model ?? null,
    eventCount: events.length, viewerRecords: viewer.length, redactions: stats.redactions,
    complete: !sanitized.errorCode && events.some(event => event.type === 'turn.completed'),
    errorCode: sanitized.errorCode ?? null,
    preservation: 'Sanitized original event objects retain all observed fields and content without truncation. Serialization and secret replacements mean these files are not byte-identical originals.',
    limitations: [
      'The viewer is a derived view: text deltas are combined, completed blocks replace their deltas, and unknown lifecycle events appear as system messages.',
      'Only observed stream events and available local OTLP segments are retained. Aborted runs can have incomplete blocks or missing final tool results.',
      'Secret spans crossing streamed message, reasoning, or tool-input deltas are replaced in every overlapping record; surrounding text and event boundaries remain.',
      'No timestamps are invented. Source event indexes and stream sequence fields preserve recorded ordering.',
      'Reasoning is present only when emitted by the provider. Hidden reasoning and unrecorded model request bodies cannot be reconstructed.',
      'Runtime homes, credentials, databases, environment files, and sandbox contents are excluded. These private artifacts have not been approved for public publication.',
    ],
    files: await Promise.all([fileEntry(directory, 'events.jsonl', 'sanitized-eve-events'), fileEntry(directory, 'viewer.jsonl', 'derived-viewer')]),
  };
  await atomicWrite(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Export only the checkpoint and recognized trace segments, never the runtime tree. */
export async function exportEveTraces({ runtime, destination, request, measurement, env = process.env }) {
  const evidence = join(runtime, 'evidence');
  let observation;
  try { observation = JSON.parse(await readFile(join(evidence, 'capture.json'), 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    observation = { events: [], prompt: request.prompt, model: request.model,
      errorCode: measurement.errorCode ?? 'missing_event_capture' };
  }
  await writeTraceEvidence(evidence, observation, env);
  // Fresh destinations prevent silently overwriting a prior run's evidence.
  await mkdir(destination, { mode: 0o700 });
  const manifest = sanitizeTrace(JSON.parse(await readFile(join(evidence, 'manifest.json'), 'utf8')), env);
  manifest.files = [];
  for (const [file, kind] of [['events.jsonl', 'sanitized-eve-events'], ['viewer.jsonl', 'derived-viewer']]) {
    const lines = (await readFile(join(evidence, file), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const stats = { redactions: 0 };
    await writeFile(join(destination, file), jsonl(sanitizeTrace(lines, env, stats)), { mode: 0o600 });
    manifest.redactions += stats.redactions;
    manifest.files.push(await fileEntry(destination, file, kind));
  }
  const spool = join(runtime, '.eve', 'traces', 'v1');
  let traces = [];
  try { traces = await readdir(spool, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  manifest.otlpSegments = 0;
  manifest.archiveGaps = [];
  for (const trace of traces.filter(entry => entry.isDirectory() && /^[0-9a-f]{32}$/.test(entry.name))) {
    const source = join(spool, trace.name, 'segments');
    if (!(await lstat(source).catch(() => null))?.isDirectory()) continue;
    for (const segment of await readdir(source, { withFileTypes: true })) {
      if (!segment.isFile() || !/^[0-9a-f]{16}\.otlp\.json$/.test(segment.name)) continue;
      let raw;
      try { raw = JSON.parse(await readFile(join(source, segment.name), 'utf8')); }
      catch {
        manifest.archiveGaps.push({ file: `otlp/${trace.name}/${segment.name}`, reason: 'invalid_or_unreadable_otlp_segment' });
        continue;
      }
      const file = `otlp/${trace.name}/${segment.name}`;
      await mkdir(join(destination, 'otlp', trace.name), { recursive: true, mode: 0o700 });
      const stats = { redactions: 0 };
      await writeFile(join(destination, file), `${JSON.stringify(sanitizeTrace(raw, env, stats))}\n`, { mode: 0o600 });
      manifest.redactions += stats.redactions;
      manifest.otlpSegments++;
      manifest.files.push(await fileEntry(destination, file, 'sanitized-otlp'));
    }
  }
  manifest.captureErrorCode = manifest.errorCode;
  manifest.errorCode = measurement.errorCode ?? manifest.errorCode;
  manifest.outcome = sanitizeTrace({ state: measurement.state, errorCode: measurement.errorCode }, env);
  manifest.complete = manifest.complete && measurement.state === 'completed';
  await writeFile(join(destination, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return { directory: destination, viewer: 'viewer.jsonl', events: 'events.jsonl', manifest: 'manifest.json' };
}
