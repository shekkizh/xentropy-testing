import { spawnSync } from 'node:child_process';

if (process.env.NODE_ENV === 'test' || process.env.EVE_MOCK_AUTHORED_MODELS === '1') {
  console.error('Live evaluation refuses NODE_ENV=test or EVE_MOCK_AUTHORED_MODELS=1 because eve can substitute mock models.');
  process.exit(2);
}
if (!process.env.OPENAI_API_KEY || !process.env.XENTROPY_EVE_MODEL) {
  console.error('Set OPENAI_API_KEY and an explicit native model ID in XENTROPY_EVE_MODEL. This command makes three paid model-backed evaluations.');
  process.exit(2);
}
const result = spawnSync(process.execPath, ['node_modules/eve/bin/eve.js', 'eval', 'pricing', '--strict', '--max-concurrency', '1', '--timeout', '60000'], {
  stdio: 'inherit', env: { ...process.env, XENTROPY_EVE_MODE: 'live', EVE_TELEMETRY_DISABLED: '1' },
});
process.exit(result.status ?? 1);
