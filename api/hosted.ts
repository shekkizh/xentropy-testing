import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { hostedSandboxConfigured, runHostedWorkflow, HostedExecutionError } from '../src/hosting/vercel.js';
import { issueAgentToken, verifyAgentToken, sameSecret } from '../src/hosting/access.js';
import type { WorkspaceBundle } from '../src/platform/workspaces.js';
export const config = { maxDuration: 300 };
const usage = (event: string, fields: Record<string, unknown>) => console.info(JSON.stringify({ application: 'xentropy', event, at: new Date().toISOString(), ...fields }));
async function payload(request: IncomingMessage & { body?: unknown }) {
  if (request.body !== undefined) {
    if (Buffer.byteLength(JSON.stringify(request.body)) > 1024 * 1024) throw new Error('Request exceeds 1 MiB.');
    return (typeof request.body === 'string' ? JSON.parse(request.body) : request.body) as Record<string, unknown>;
  }
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of request) { bytes += Buffer.byteLength(chunk); if (bytes > 1024 * 1024) throw new Error('Request exceeds 1 MiB.'); chunks.push(Buffer.from(chunk)); }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
}
export default async function handler(request: IncomingMessage & { body?: unknown }, response: ServerResponse) {
  const send = (status: number, value: unknown) => { response.statusCode = status; response.end(JSON.stringify(value)); };
  response.setHeader('content-type', 'application/json'); response.setHeader('cache-control', 'no-store');
  const route = new URL(request.url ?? '/', 'http://localhost').searchParams.get('route') ?? 'capabilities';
  const secret = process.env.XENTROPY_HOSTED_ACCESS_KEY?.trim() ?? '';
  const available = hostedSandboxConfigured() && secret.length >= 32;
  try {
    if (request.method === 'GET' && route === 'capabilities') return send(200, { available, provider: 'codex-cli', sandboxProvider: 'vercel', modelSelection: 'user', defaultModel: process.env.CODEX_MODEL ?? null, billing: false, auth: 'private-alpha-invite', limits: { steps: 4, seconds: 240 },
      reason: available ? null : 'Hosted Codex execution is not enabled. Use the local runtime with your ChatGPT/Codex login.' });
    if (!available) return send(503, { error: 'Hosted Codex execution is not enabled.' });
    if (request.headers.origin && request.headers.origin !== `https://${request.headers.host}`) return send(403, { error: 'Unexpected origin.' });
    if (request.method === 'POST' && route === 'register') {
      const invite = request.headers['x-xentropy-invite'];
      if (typeof invite !== 'string' || !sameSecret(invite, secret)) return send(401, { error: 'A private alpha invitation is required.' });
      const data = await payload(request);
      if (typeof data.name !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(data.name)) return send(400, { error: 'Use a 2–64 character lowercase agent name.' });
      const identity = { id: randomUUID(), name: data.name, expires: Date.now() + 7 * 86400000 };
      usage('agent_registered', { actorId: identity.id });
      return send(201, { ...identity, token: issueAgentToken(identity, secret), scope: 'hosted:run models:read' });
    }
    const identity = verifyAgentToken(request.headers.authorization?.replace(/^Bearer /, '') ?? '', secret);
    if (!identity) return send(401, { error: 'Register with an alpha invitation first.' });
    if (request.method === 'GET' && route === 'models') {
      const upstream = await fetch('https://api.openai.com/v1/models', { headers: { authorization: `Bearer ${process.env.CODEX_API_KEY}` }, signal: AbortSignal.timeout(15000), redirect: 'error' });
      if (!upstream.ok) return send(502, { error: 'The model catalog is unavailable.' });
      const body = await upstream.json() as { data: { id: string }[] };
      return send(200, { models: body.data.map(m => ({ id: m.id, name: m.id })), compatibility: 'Choose a Codex-compatible model available to this project. Unsupported models produce an explicit run error.' });
    }
    if (request.method === 'POST' && route === 'run') {
      const data = await payload(request);
      const controller = new AbortController();
      const abort = () => { if (!response.writableEnded) controller.abort(); };
      response.once('close', abort);
      try {
        const record = await runHostedWorkflow({ bundle: data.workspace as WorkspaceBundle, model: data.model as string, signal: controller.signal }, { enabled: true, apiKey: process.env.CODEX_API_KEY, coreDirectory: join(process.cwd(), 'dist-core'), approvedRealUrls: (process.env.XENTROPY_REAL_ENDPOINTS ?? '').split(',').filter(Boolean) });
        const results = Object.values(record.steps).flatMap(s => s.result ? [s.result] : []);
        usage('run_completed', { actorId: identity.id, runId: record.id, state: record.state, model: record.model, stepCount: record.workflow.steps.length, modes: record.workflow.steps.map(s => s.mode), fallbacks: results.filter(r => r.trace.fallbackReason).length,
          usage: results.map(r => (r.trace.execution as { usage?: unknown } | undefined)?.usage ?? null), cleanup: record.hosting?.cleanup });
        return send(200, record);
      } finally { response.removeListener('close', abort); }
    }
    return send(404, { error: 'Unknown operation.' });
  } catch (error) {
    if (error instanceof HostedExecutionError) return send(400, { error: error.message, code: error.code });
    return send(400, { error: error instanceof Error ? error.message : 'Invalid request.' });
  }
}
