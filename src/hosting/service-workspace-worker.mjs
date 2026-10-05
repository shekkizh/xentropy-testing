// Runs inside one disposable VM. Provider credentials are injected outside the
// VM by the egress firewall; this process receives no real provider credential.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ServiceWorkspaceManager } from './service-workspaces.js';

const root = dirname(fileURLToPath(import.meta.url));
const output = join(root, 'result.json');
// These VM-provided values contain transport configuration, not provider keys.
// The same allowlist is used for preparation and native service subprocesses.
const TRANSPORT_ENVIRONMENT_KEYS = ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
async function execute() {
  const request = JSON.parse(await readFile(join(root, 'request.json'), 'utf8'));
  if (!['prepare', 'run'].includes(request.operation) || !Number.isFinite(request.deadline) || request.deadline <= Date.now()) throw new Error('Invalid workspace request.');
  if (request.operation === 'prepare' && (typeof request.model !== 'string' || !request.model.trim())) throw new Error('Choose a model for preparation.');
  const remaining = Math.max(1, Math.min(240000, request.deadline - Date.now() - 1000));
  const transportEnvironment = Object.fromEntries(TRANSPORT_ENVIRONMENT_KEYS.flatMap(key => typeof process.env[key] === 'string' ? [[key, process.env[key]]] : []));
  const manager = new ServiceWorkspaceManager(join(root, 'data'), { timeoutMs: remaining, prepareTimeoutMs: remaining, runtimeEnvironment: transportEnvironment });
  await manager.init();
  let record;
  try {
    record = await manager.create(request.spec);
    if (request.operation === 'prepare') {
      const { CodexWorkspaceAgent } = await import('./service-agent.js');
      // Vercel installs a per-VM firewall CA. Preserve its transport settings in
      // the Codex child, without passing unrelated environment or credentials.
      // The disposable microVM is the isolation boundary. Codex's nested Linux
      // sandbox requires namespaces this provider does not expose to the guest.
      const agent = new CodexWorkspaceAgent({ model: request.model, useCliAuth: false, sandboxMode: 'danger-full-access', apiKey: 'xentropy-egress-placeholder', env: transportEnvironment,
        config: { model_provider: 'xentropy_hosted', model_providers: { xentropy_hosted: { name: 'Xentropy hosted', base_url: 'https://api.openai.com/v1', env_key: 'CODEX_API_KEY', wire_api: 'responses', requires_openai_auth: false, supports_websockets: false } } } });
      // A fresh VM executes every remote operation; dependency directories are
      // omitted from export, so the generated entry point must reinstall them.
      await manager.prepare(record.id, { prepare: (directory, instructions, signal) => agent.prepare(directory,
        `${instructions}\n\nREMOTE EXECUTION: This workspace runs inside a disposable microVM. Preparation and Run use separate VMs. Include dependency installation in the reproducible launch entry point; node_modules, virtual environments and caches are not exported. Run must perform a bounded workflow/test command and exit; native clients and services should run together inside this VM. No public service ports are exposed.`, signal) });
    } else await manager.start(record.id);
    do { await delay(50); record = await manager.get(record.id); } while (['preparing', 'running'].includes(record.state));
    let spec = request.spec;
    try { spec = await manager.export(record.id); }
    catch {
      record = { ...record, state: 'failed', error: 'Generated artifacts could not be exported safely within the workspace file limits. The original input files are returned.' };
    }
    await writeFile(output, JSON.stringify({ record, spec }), { mode: 0o600 });
  } finally { await manager.close(); }
}
try { await mkdir(root, { recursive: true }); await execute(); }
catch { console.error('Hosted service workspace failed before returning completed evidence.'); process.exitCode = 1; }
