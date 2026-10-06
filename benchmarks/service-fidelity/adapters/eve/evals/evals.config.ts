import { defineEvalConfig } from 'eve/evals';
export default defineEvalConfig({ maxConcurrency: 1,
  timeoutMs: Number(process.env.FIDELITY_EVE_TIMEOUT_MS ?? 900_000) });
