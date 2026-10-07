const MODEL = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function modelProvider(model) { return model.includes('/') ? 'gateway' : 'openai'; }
const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd'];

export function validateRequest(request, env = process.env) {
  if (env.NODE_ENV === 'test' || env.EVE_MOCK_AUTHORED_MODELS === '1') throw new Error('mocking_forbidden');
  if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some(key => !['prompt', 'model', 'sandboxName', 'timeoutMs'].includes(key))
      || typeof request.prompt !== 'string' || !request.prompt.trim() || request.prompt.length > 1_000_000
      || typeof request.model !== 'string' || !MODEL.test(request.model)
      || typeof request.sandboxName !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(request.sandboxName)
      || !Number.isInteger(request.timeoutMs) || request.timeoutMs < 1_000 || request.timeoutMs > 3_600_000) {
    throw new Error('invalid_request');
  }
  if (!(modelProvider(request.model) === 'gateway' ? env.AI_GATEWAY_API_KEY : env.OPENAI_API_KEY)) throw new Error('missing_model_credentials');
  if (!(env.VERCEL_TOKEN && env.VERCEL_TEAM_ID && env.VERCEL_PROJECT_ID) && !env.VERCEL_OIDC_TOKEN) {
    throw new Error('missing_sandbox_credentials');
  }
  return request;
}

export function redactSummary(value, env = process.env) {
  if (typeof value !== 'string') return null;
  let text = value;
  for (const key of ['OPENAI_API_KEY', 'AI_GATEWAY_API_KEY', 'VERCEL_TOKEN', 'VERCEL_OIDC_TOKEN']) {
    if (env[key]) text = text.replaceAll(env[key], '[REDACTED]');
  }
  return text.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g, '[REDACTED]').slice(0, 16_000);
}

export function sanitizeUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const usage = Object.fromEntries(USAGE_KEYS.filter(key =>
    typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0
  ).map(key => [key, value[key]]));
  if (Object.keys(usage).length && value.partial === true) usage.partial = true;
  return Object.keys(usage).length ? usage : null;
}

// A hard deadline can arrive before Eve emits session usage. Keep only fields
// reported for every completed model call, and label these known subtotals.
export function usageFromEvents(events) {
  const terminal = events.findLast(event =>
    ['session.waiting', 'turn.waiting', 'session.failed', 'session.completed'].includes(event.type));
  const sessionUsage = sanitizeUsage(terminal?.data?.usage);
  if (sessionUsage) return sessionUsage;
  const completed = events.filter(event => event.type === 'step.completed').map(event => sanitizeUsage(event.data?.usage));
  if (!completed.length) return null;
  const totals = Object.fromEntries(USAGE_KEYS.filter(key => completed.every(usage => typeof usage?.[key] === 'number'))
    .map(key => [key, completed.reduce((total, usage) => total + usage[key], 0)]));
  return Object.keys(totals).length ? { ...totals, partial: true } : null;
}

export function failedResult(model = null, errorCode = 'execution_failed', durationMs = 0) {
  return { state: 'failed', model, observedModels: [], usage: null, durationMs,
    toolCalls: null, summary: null, errorCode };
}

/**
 * @param {{ model: string, events?: import('eve/evals').EveEvalTurn['events'],
 * turn?: import('eve/evals').EveEvalTurn, durationMs: number, errorCode?: string | null }} measurement
 */
export function measureTurn({ model, events = [], turn, durationMs, errorCode = null }, env = process.env) {
  const result = failedResult(model, errorCode, Math.round(durationMs));
  result.observedModels = [...new Set(events.filter(event => event.type === 'step.started')
    .map(event => event.data?.modelId).filter(id => typeof id === 'string' && /^[A-Za-z0-9/._:-]{1,200}$/.test(id)))];
  result.usage = usageFromEvents(events);
  result.toolCalls = turn ? turn.toolCalls.length : events.length
    ? events.filter(event => event.type === 'actions.requested').reduce((count, event) =>
      count + (event.data?.actions ?? []).filter(action => action.kind === 'tool-call').length, 0) : null;
  result.summary = redactSummary(turn?.message, env);
  if (!result.errorCode && (turn?.status === 'failed' || events.some(event =>
    ['turn.failed', 'session.failed'].includes(event.type)))) result.errorCode = 'execution_failed';
  if (!result.errorCode && events.some(event => event.type === 'turn.cancelled')) result.errorCode = 'cancelled';
  if (!result.errorCode && (turn?.inputRequests?.length || events.some(event => event.type === 'turn.waiting'))) {
    result.errorCode = 'input_required';
  }
  if (!result.errorCode && (!result.observedModels.length || result.observedModels.some(id =>
    /mock|fixture/i.test(id) || !(id === model || id === `openai/${model}`)))) {
    result.errorCode = 'model_provenance_mismatch';
  }
  if (!result.errorCode && (!result.summary?.trim() || !events.some(event => event.type === 'turn.completed'))) {
    result.errorCode = 'incomplete_turn';
  }
  if (!result.errorCode) result.state = 'completed';
  return result;
}
