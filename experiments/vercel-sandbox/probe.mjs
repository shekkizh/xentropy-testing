// Opt-in live infrastructure probe. No model calls, public ports or deployment.
import { Sandbox } from '@vercel/sandbox';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

if (!process.argv.includes('--live')) {
  console.log('Run with --live to create one disposable Vercel Sandbox (120s timeout).');
  process.exit(0);
}
const credentials = process.env.VERCEL_TOKEN
  ? { token: process.env.VERCEL_TOKEN, teamId: required('VERCEL_TEAM_ID'), projectId: required('VERCEL_PROJECT_ID') }
  : {}; // The SDK can also use VERCEL_OIDC_TOKEN on a linked project.
function required(name) {
  if (!process.env[name]) throw new Error(`Set ${name}.`);
  return process.env[name];
}
const fixtureRoot = new URL('../fixtures/pricing/', import.meta.url);
const root = '/vercel/sandbox';
const started = performance.now();
const report = {
  kind: 'vercel-sandbox-infrastructure-probe', startedAt: new Date().toISOString(),
  modelInference: false, simulationFidelityMeasured: false, state: 'failed',
  timeoutMs: 120_000, sandbox: null, cleanup: 'not-created', durationMs: null,
  providerCostUsd: null, evidence: null, error: null,
};
let sandbox;
const signal = AbortSignal.timeout(report.timeoutMs);
const legacyPolicy = process.argv.includes('--legacy-policy');
const networkPolicy = legacyPolicy ? { allow: ['registry.npmjs.org'], subnets: { deny: [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8',
] } } : 'deny-all';
report.kind = legacyPolicy ? 'historical-33f14af-network-policy-probe' : report.kind;
try {
  sandbox = await Sandbox.create({ ...credentials, image: 'vercel/sandbox/node:24',
    persistent: false, timeout: report.timeoutMs, resources: { vcpus: 2 },
    networkPolicy, signal,
  });
  report.sandbox = { name: sandbox.name, vcpus: sandbox.vcpus, memoryMb: sandbox.memory };
  report.cleanup = 'unconfirmed';
  if (legacyPolicy) await sandbox.update({ networkPolicy: 'deny-all' }, { signal });
  await sandbox.writeFiles(await Promise.all(['component.json', 'catalog.json'].map(async name => ({
    path: `${root}/${name}`, content: await readFile(new URL(name, fixtureRoot)),
  }))), { signal });
  await sandbox.writeFiles([{ path: `${root}/probe.mjs`, content: Buffer.from(`
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
const catalog = JSON.parse(await readFile('catalog.json', 'utf8'));
const definition = JSON.parse(await readFile('component.json', 'utf8'));
const server = createServer(async (request, response) => {
  let raw = ''; for await (const chunk of request) raw += chunk;
  const { sku, quantity } = JSON.parse(raw);
  const item = Object.hasOwn(catalog, sku) ? catalog[sku] : undefined;
  const status = !Number.isInteger(quantity) || quantity < 1 ? 400 : item ? 200 : 404;
  const body = status === 400 ? { error: 'invalid_input' } : !item ? { error: 'unknown_sku' }
    : { sku, subtotalCents: item.unitCents * quantity, currency: item.currency };
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const results = [];
try {
  for (const [id, input, status, body] of [
    ['known-sku', { sku: 'WIDGET-1', quantity: 2 }, 200, { sku: 'WIDGET-1', subtotalCents: 5000, currency: 'USD' }],
    ['unknown-sku', { sku: 'MISSING', quantity: 1 }, 404, { error: 'unknown_sku' }],
    ['invalid-quantity', { sku: 'WIDGET-1', quantity: 0 }, 400, { error: 'invalid_input' }],
  ]) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + definition.operation.path,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
    const actual = await response.json();
    assert.equal(response.status, status); assert.deepEqual(actual, body);
    results.push({ id, passed: true, status: response.status, body: actual });
  }
  await writeFile('probe-result.json', JSON.stringify({ node: process.version, platform: process.platform, cases: results }));
} finally { await new Promise(resolve => server.close(resolve)); }
`) }], { signal });
  const command = await sandbox.runCommand({ cmd: 'node', args: ['probe.mjs'], cwd: root, timeoutMs: 30_000, signal });
  if (command.exitCode !== 0) {
    console.error((await command.stderr()).slice(-4096));
    throw new Error('probe-command-failed');
  }
  const buffer = await sandbox.readFileToBuffer({ path: `${root}/probe-result.json` }, { signal });
  if (!buffer || buffer.length > 32_768) throw new Error('invalid-probe-result');
  report.evidence = JSON.parse(buffer.toString());
  if (report.evidence.cases?.length !== 3 || !report.evidence.cases.every(entry => entry.passed)) throw new Error('probe-assertions-failed');
  report.state = 'passed';
} catch (error) {
  // SDK errors can contain request headers. Do not serialize them.
  report.error = { category: sandbox ? 'execution_failed' : 'sandbox_creation_failed',
    status: Number.isInteger(error?.response?.status) ? error.response.status : null,
    invalidCidr: String(error?.message ?? '').match(/Invalid CIDR "([0-9a-fA-F:./]+)"/)?.[1] ?? null };
  if (!sandbox && (!report.error.status || report.error.status >= 500)) report.cleanup = 'allocation-unknown';
} finally {
  if (sandbox) {
    try { await sandbox.stop({ signal: AbortSignal.timeout(30_000) }); report.cleanup = 'stopped'; }
    catch { report.cleanup = 'unconfirmed'; }
  }
  report.durationMs = Math.round(performance.now() - started);
  const directory = new URL('../../artifacts/vercel-exploration/', import.meta.url);
  await mkdir(directory, { recursive: true });
  const output = new URL(legacyPolicy ? 'legacy-policy-probe.json' : 'sandbox-probe.json', directory);
  await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
  console.log(`Saved ${fileURLToPath(output)}`);
  if (report.state !== 'passed' || report.cleanup !== 'stopped') process.exitCode = 1;
}
