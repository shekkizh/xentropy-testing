import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportEveTraces } from './lib/traces.mjs';
import { failedResult, redactSummary, sanitizeUsage, validateRequest } from './lib/protocol.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const [requestPath, resultPath, ...extra] = process.argv.slice(2);
if (extra.length || !requestPath || !resultPath || !isAbsolute(requestPath) || !isAbsolute(resultPath)
    || resolve(requestPath) === resolve(resultPath)) {
  console.error('Usage: node run.mjs <absolute-request.json> <absolute-result.json>');
  process.exit(2);
}
const started = performance.now();
let result = failedResult();
let runtime;
let request;
try {
  try { request = JSON.parse(await readFile(requestPath, 'utf8')); }
  catch { throw new Error('invalid_request'); }
  result.model = typeof request?.model === 'string' && /^[A-Za-z0-9/._:-]{1,200}$/.test(request.model) ? request.model : null;
  validateRequest(request);
  runtime = await mkdtemp(join(tmpdir(), 'fidelity-eve-'));
  for (const path of ['agent', 'evals', 'lib', 'package.json', 'tsconfig.json']) {
    await cp(join(root, path), join(runtime, path), { recursive: true });
  }
  await symlink(join(root, 'node_modules'), join(runtime, 'node_modules'), 'dir');
  const internalRequest = join(runtime, 'request.json');
  const internalResult = join(runtime, 'result.json');
  await writeFile(internalRequest, JSON.stringify(request), { mode: 0o600 });
  const env = Object.fromEntries([
    'PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
    'OPENAI_API_KEY', 'AI_GATEWAY_API_KEY', 'VERCEL_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID', 'VERCEL_OIDC_TOKEN',
  ].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  Object.assign(env, {
    NODE_ENV: 'production', EVE_TELEMETRY_DISABLED: '1',
    FIDELITY_EVE_REQUEST: internalRequest, FIDELITY_EVE_RESULT: internalResult,
    FIDELITY_EVE_MODEL: request.model, FIDELITY_EVE_SANDBOX_NAME: request.sandboxName,
    FIDELITY_EVE_TIMEOUT_MS: String(request.timeoutMs),
    FIDELITY_EVE_DEADLINE: String(Date.now() + request.timeoutMs),
  });
  const child = spawn(process.execPath, [join(root, 'node_modules/eve/bin/eve.js'),
    'eval', 'prepare', '--strict', '--max-concurrency', '1', '--timeout', String(request.timeoutMs), '--skip-report'], {
    cwd: runtime, env, stdio: 'ignore', detached: process.platform !== 'win32',
  });
  let timedOut = false;
  let interrupted = false;
  const stop = () => {
    try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); }
    catch { /* Already exited. */ }
  };
  const timer = setTimeout(() => { timedOut = true; stop(); }, request.timeoutMs);
  const onInterrupt = () => { interrupted = true; stop(); };
  process.once('SIGTERM', onInterrupt);
  process.once('SIGINT', onInterrupt);
  let code;
  try {
    code = await new Promise((resolveExit, reject) => {
      child.once('error', () => reject(new Error('launcher_failed')));
      child.once('close', resolveExit);
    });
  } finally {
    clearTimeout(timer);
    process.removeListener('SIGTERM', onInterrupt);
    process.removeListener('SIGINT', onInterrupt);
    stop();
  }
  try {
    const measured = JSON.parse(await readFile(internalResult, 'utf8'));
    result = {
      state: measured.state === 'completed' ? 'completed' : 'failed', model: request.model,
      observedModels: Array.isArray(measured.observedModels) ? measured.observedModels.filter(id =>
        typeof id === 'string' && /^[A-Za-z0-9/._:-]{1,200}$/.test(id)) : [],
      usage: sanitizeUsage(measured.usage), durationMs: 0,
      toolCalls: Number.isInteger(measured.toolCalls) && measured.toolCalls >= 0 ? measured.toolCalls : null,
      summary: redactSummary(measured.summary),
      errorCode: typeof measured.errorCode === 'string' && /^[a-z_]{1,64}$/.test(measured.errorCode) ? measured.errorCode : null,
    };
  } catch { result.errorCode = 'missing_result'; }
  if (timedOut || interrupted || code !== 0) {
    result.state = 'failed';
    result.errorCode = timedOut ? 'timeout' : interrupted ? 'cancelled' : result.errorCode ?? 'eval_failed';
  }
} catch (error) {
  const allowed = ['mocking_forbidden', 'invalid_request', 'missing_model_credentials', 'missing_sandbox_credentials', 'launcher_failed'];
  result.errorCode = allowed.includes(error?.message) ? error.message : 'launcher_failed';
} finally {
  if (runtime) {
    const evidence = resultPath.replace(/\.json$/, '') + '.traces';
    try {
      result.traceArtifacts = await exportEveTraces({ runtime, destination: evidence, request, measurement: result });
    } catch (error) {
      if (error.code !== 'ENOENT') { result.state = 'failed'; result.errorCode = 'trace_export_failed'; }
    }
    await rm(runtime, { recursive: true, force: true });
  }
  result.durationMs = Math.round(performance.now() - started);
  await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
}
process.exitCode = result.state === 'completed' ? 0 : 1;
