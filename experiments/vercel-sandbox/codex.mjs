// Opt-in live check of the existing adapter, with a synthetic public fixture.
import { Sandbox } from '@vercel/sandbox';
import { loadComponent } from '@xentropy/core';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runHostedWorkflow } from '../../src/hosting/vercel.ts';

if (!process.argv.includes('--live')) {
  console.log('Run with node --import tsx experiments/vercel-sandbox/codex.mjs --live. Requires CODEX_API_KEY and CODEX_MODEL.');
  process.exit(0);
}
for (const name of ['CODEX_API_KEY', 'CODEX_MODEL']) if (!process.env[name]) throw new Error(`Set ${name}.`);
const credentials = process.env.VERCEL_TOKEN ? {
  token: process.env.VERCEL_TOKEN, teamId: process.env.VERCEL_TEAM_ID, projectId: process.env.VERCEL_PROJECT_ID,
} : {};
if (process.env.VERCEL_TOKEN && (!credentials.teamId || !credentials.projectId)) throw new Error('Set VERCEL_TEAM_ID and VERCEL_PROJECT_ID.');
const component = await loadComponent(fileURLToPath(new URL('../../examples/pricing/component.json', import.meta.url)));
const bundle = { format: 'xentropy-workspace', version: 1,
  components: [{ definition: component.definition, documents: Object.fromEntries(component.documents.map(doc => [doc.path, doc.text])) }],
  workflow: { name: 'Vercel exploration: pricing smoke', steps: [
    { id: 'quote', component: 'pricing', mode: 'simulate', input: { sku: 'WIDGET-1', quantity: 2 },
      expect: { status: 200, source: 'codex', body: { sku: 'WIDGET-1', subtotalCents: 5000, currency: 'USD' } } },
  ] },
};
const report = { kind: 'existing-codex-sandbox-adapter', startedAt: new Date().toISOString(),
  model: process.env.CODEX_MODEL, state: 'failed', run: null, error: null,
  phases: [], durationMs: null, providerCostUsd: null, cleanup: 'not-created', sandboxName: null,
  providerError: null };
const started = Date.now();
try {
  report.run = await runHostedWorkflow({ bundle, model: process.env.CODEX_MODEL }, {
    enabled: true, apiKey: process.env.CODEX_API_KEY,
    coreDirectory: fileURLToPath(new URL('../../dist-core/', import.meta.url)),
  }, async options => {
    const creation = Date.now();
    let sandbox;
    try { sandbox = await Sandbox.create({ ...options, ...credentials }); }
    catch (error) {
      // Only bounded diagnostics, never the SDK's headers or full error object.
      report.providerError = {
        httpStatus: Number.isInteger(error?.response?.status) ? error.response.status : null,
        invalidCidr: String(error?.message ?? '').match(/Invalid CIDR "([0-9a-fA-F:./]+)"/)?.[1] ?? null,
      };
      if (!report.providerError.httpStatus || report.providerError.httpStatus >= 500) report.cleanup = 'allocation-unknown';
      throw error;
    }
    report.sandboxName = sandbox.name;
    report.cleanup = 'unconfirmed';
    report.phases.push({ phase: 'create', durationMs: Date.now() - creation });
    return {
      name: sandbox.name,
      mkDir: (...args) => sandbox.mkDir(...args),
      writeFiles: (...args) => sandbox.writeFiles(...args),
      update: (...args) => sandbox.update(...args),
      readFileToBuffer: (...args) => sandbox.readFileToBuffer(...args),
      runCommand: async params => {
        const start = Date.now();
        const result = await sandbox.runCommand(params);
        report.phases.push({ phase: params.cmd === 'npm' ? 'install' : 'worker', durationMs: Date.now() - start, exitCode: result.exitCode });
        return result;
      },
      stop: async options => { const result = await sandbox.stop(options); report.cleanup = 'stopped'; return result; },
    };
  });
  report.state = report.run.state;
} catch (error) {
  report.error = { code: typeof error?.code === 'string' ? error.code : 'unclassified_failure' };
} finally {
  report.durationMs = Date.now() - started;
  const directory = new URL('../../artifacts/vercel-exploration/', import.meta.url);
  await mkdir(directory, { recursive: true });
  await writeFile(new URL('codex-sandbox.json', directory), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
  if (report.state !== 'passed' || report.cleanup !== 'stopped') process.exitCode = 1;
}
