import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { hostedSandboxConfigured } from '../hosting/vercel.js';
import { createService } from './server.js';
import { ServiceStore } from './store.js';
import { servicePlan } from './plans.js';

const directory = process.env.XENTROPY_SERVICE_DATA_DIR ? resolve(process.env.XENTROPY_SERVICE_DATA_DIR) : join(homedir(), '.config', 'xentropy-service');
const { values, positionals } = parseArgs({ allowPositionals: true, options: { name: { type: 'string' }, plan: { type: 'string' }, account: { type: 'string' } } });
const command = positionals[0] ?? 'serve';
if (command === 'serve') {
  const port = Number(process.env.PORT ?? 4318);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be between 1024 and 65535.');
  const allowedModels = (process.env.XENTROPY_SERVICE_MODELS ?? process.env.CODEX_MODEL ?? '').split(',').map(model => model.trim()).filter(Boolean);
  const token = process.env.VERCEL_TOKEN?.trim();
  const teamId = process.env.VERCEL_TEAM_ID?.trim();
  const projectId = process.env.VERCEL_PROJECT_ID?.trim();
  if ([token, teamId, projectId].some(Boolean) && ![token, teamId, projectId].every(Boolean)) throw new Error('External Sandbox authentication requires VERCEL_TOKEN, VERCEL_TEAM_ID, and VERCEL_PROJECT_ID together.');
  const sandboxCredentials = token && teamId && projectId ? { token, teamId, projectId } : undefined;
  const sandboxAvailable = process.env.XENTROPY_HOSTED_SANDBOX === 'vercel' && Boolean(sandboxCredentials || process.env.VERCEL_OIDC_TOKEN?.trim());
  const browserOrigins = (process.env.XENTROPY_SERVICE_BROWSER_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
  const approvedDomains = (process.env.XENTROPY_SERVICE_DOMAINS ?? '').split(',').map(domain => domain.trim()).filter(Boolean);
  const app = await createService({ directory, allowedModels, browserOrigins, allowLocalBrowserOrigins: process.env.XENTROPY_SERVICE_ALLOW_LOCAL_ORIGINS === '1',
    hosted: { enabled: hostedSandboxConfigured() && sandboxAvailable, apiKey: process.env.CODEX_API_KEY, sandboxCredentials,
      coreDirectory: join(process.cwd(), 'dist-core'), componentCoreDirectory: join(process.cwd(), 'dist-service-core') },
    workspaces: { enabled: process.env.XENTROPY_SERVICE_WORKSPACES === '1' && sandboxAvailable, apiKey: process.env.CODEX_API_KEY,
      trustedPreparation: process.env.XENTROPY_SERVICE_TRUSTED_PREPARATION === '1',
      artifactDirectory: join(process.cwd(), 'dist-service-workspace'), approvedDomains, sandboxCredentials } });
  try { await app.listen({ port, host: process.env.XENTROPY_SERVICE_HOST ?? '127.0.0.1' }); }
  catch (error) { await app.close(); throw error; }
  console.log(`Xentropy component service → port ${port}. Free pilot only; subscriptions coming soon.`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { void app.close().then(() => process.exit(0)); });
} else {
  const store = await ServiceStore.open(directory);
  try {
    if (command === 'create') console.log(JSON.stringify(await store.createAccount(values.name ?? '', servicePlan(values.plan ?? 'free').id), null, 2));
    else if (command === 'rotate-key') console.log(JSON.stringify(await store.rotateCredential(values.account ?? ''), null, 2));
    else throw new Error('Use serve, create --name NAME --plan free, or rotate-key --account ID.');
  } finally { await store.close(); }
}
