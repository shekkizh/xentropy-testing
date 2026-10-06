import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexSimulator } from '@xentropy/core';
import { componentRequest, grade } from '../lib/benchmark.mjs';

if (!process.env.OPENAI_API_KEY || !process.env.XENTROPY_CODEX_MODEL) {
  console.error('Set OPENAI_API_KEY and XENTROPY_CODEX_MODEL. This command makes three paid Codex calls.');
  process.exit(2);
}
// An empty Codex home prevents reuse of a cached personal subscription login.
const codexHome = await mkdtemp(join(tmpdir(), 'xentropy-eve-baseline-'));
process.env.CODEX_HOME = codexHome;
process.env.CODEX_API_KEY = process.env.OPENAI_API_KEY;
try {
  const cases = JSON.parse(await readFile('evals/data/pricing.json', 'utf8'));
  const simulator = new CodexSimulator(undefined, process.env.XENTROPY_CODEX_MODEL);
  let passed = true;
  for (const testCase of cases) {
    const started = performance.now();
    const signal = AbortSignal.timeout(60000);
    const measurement = { case: testCase.id, provider: 'codex', model: process.env.XENTROPY_CODEX_MODEL,
      revision: null, promptHash: null, schemaHash: null, durationMs: 0, usage: null,
      outcome: { contractValid: false, behaviorCorrect: false }, error: null };
    try {
      const request = await componentRequest(testCase.input);
      Object.assign(measurement, { revision: request.component.revision, promptHash: request.promptHash, schemaHash: request.schemaHash });
      const result = await simulator.simulate(request.component, testCase.input, signal);
      measurement.outcome = grade(request.component, { status: result.status, body: result.body }, testCase.expected);
      measurement.usage = result.execution?.usage ?? null;
    } catch {
      // Do not persist provider exception text: it may contain prompts or credentials.
      measurement.error = signal.aborted ? 'deadline_exceeded' : 'execution_failed';
    } finally {
      measurement.durationMs = performance.now() - started;
      console.log(JSON.stringify(measurement));
    }
    passed &&= !measurement.error && measurement.outcome.contractValid && measurement.outcome.behaviorCorrect;
  }
  process.exitCode = passed ? 0 : 1;
} finally { await rm(codexHome, { recursive: true, force: true }); }
