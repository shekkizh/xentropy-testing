import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createService } from './server.js';
import { ServiceStore } from './store.js';
import { servicePlan } from './plans.js';
import { serviceClerkConfiguration, servicePreparationConfiguration, serviceSandboxAuthentication } from './config.js';

const directory = process.env.XENTROPY_SERVICE_DATA_DIR ? resolve(process.env.XENTROPY_SERVICE_DATA_DIR) : join(homedir(), '.config', 'xentropy-service');
const { values, positionals } = parseArgs({ allowPositionals: true, options: { name: { type: 'string' }, plan: { type: 'string' }, account: { type: 'string' } } });
const command = positionals[0] ?? 'serve';
if (command === 'serve') {
  const port = Number(process.env.PORT ?? 4318);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be between 1024 and 65535.');
  const { allowedModels, ...preparation } = servicePreparationConfiguration();
  const { sandboxCredentials, sandboxAvailable } = serviceSandboxAuthentication();
  const browserOrigins = (process.env.XENTROPY_SERVICE_BROWSER_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean);
  const approvedDomains = (process.env.XENTROPY_SERVICE_DOMAINS ?? '').split(',').map(domain => domain.trim()).filter(Boolean);
  const modelCreditRates = JSON.parse(process.env.XENTROPY_SERVICE_MODEL_CREDIT_RATES ?? '{}');
  const runCreditMicroUsd = process.env.XENTROPY_SERVICE_RUN_CREDIT_MICRO_USD === undefined ? undefined : Number(process.env.XENTROPY_SERVICE_RUN_CREDIT_MICRO_USD);
  const maxConcurrent = process.env.XENTROPY_SERVICE_WORKERS === undefined ? undefined : Number(process.env.XENTROPY_SERVICE_WORKERS);
  const app = await createService({ directory, clerk: serviceClerkConfiguration(), allowedModels, modelCreditRates, runCreditMicroUsd, maxConcurrent, browserOrigins, allowLocalBrowserOrigins: process.env.XENTROPY_SERVICE_ALLOW_LOCAL_ORIGINS === '1',
    workspaces: { enabled: process.env.XENTROPY_SERVICE_WORKSPACES === '1' && sandboxAvailable, ...preparation, eveTraceDirectory: join(directory, 'eve-traces'),
      trustedPreparation: process.env.XENTROPY_SERVICE_TRUSTED_PREPARATION === '1',
      artifactDirectory: join(process.cwd(), 'dist-service-workspace'), approvedDomains, sandboxCredentials } });
  try { await app.listen({ port, host: process.env.XENTROPY_SERVICE_HOST ?? '127.0.0.1' }); }
  catch (error) { await app.close(); throw error; }
  console.log(`Xentropy workspace service → port ${port}. Free subscription: $5 monthly simulation credits; paid subscriptions coming soon.`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { void app.close().then(() => process.exit(0)); });
} else {
  const store = await ServiceStore.open(directory);
  try {
    if (command === 'create') console.log(JSON.stringify(await store.createAccount(values.name ?? '', servicePlan(values.plan ?? 'free').id), null, 2));
    else if (command === 'rotate-key') console.log(JSON.stringify(await store.rotateCredential(values.account ?? ''), null, 2));
    else throw new Error('Use serve, create --name NAME --plan free, or rotate-key --account ID.');
  } finally { await store.close(); }
}
