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
  const app = await createService({ directory, allowedModels, hosted: { enabled: hostedSandboxConfigured(), apiKey: process.env.CODEX_API_KEY, coreDirectory: join(process.cwd(), 'dist-core'), componentCoreDirectory: join(process.cwd(), 'dist-service-core') } });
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
