import { readFile } from 'node:fs/promises';
import { defineEval, type EveEvalTurn } from 'eve/evals';
import { equals } from 'eve/evals/expect';
import { componentRequest, grade } from '../lib/benchmark.mjs';

const cases = JSON.parse(await readFile('evals/data/pricing.json', 'utf8')) as {
  id: string; input: { sku: string; quantity: number }; expected: unknown;
}[];
export default cases.map(testCase => defineEval({
  description: `Pricing contract holdout: ${testCase.id}`,
  async test(t) {
    const started = performance.now();
    const measurement: {
      case: string; provider: string; model: string | undefined; observedModels: string[]; durationMs: number; usage: unknown;
      revision: string | null; promptHash: string | null; schemaHash: string | null;
      outcome: { contractValid: boolean; behaviorCorrect: boolean }; error: string | null;
    } = { case: testCase.id, provider: process.env.XENTROPY_EVE_MODE === 'live' ? 'eve-openai' : 'eve-fixture',
      model: process.env.XENTROPY_EVE_MODE === 'live' ? process.env.XENTROPY_EVE_MODEL : 'component-fixture',
      observedModels: [], durationMs: 0, usage: null, revision: null, promptHash: null, schemaHash: null,
      outcome: { contractValid: false, behaviorCorrect: false }, error: null };
    let turn: EveEvalTurn | undefined;
    try {
      const request = await componentRequest(testCase.input);
      Object.assign(measurement, { revision: request.component.revision, promptHash: request.promptHash, schemaHash: request.schemaHash });
      turn = await t.send(request.prompt, { outputSchema: JSON.parse(JSON.stringify(request.outputSchema)) });
      measurement.observedModels = [...new Set(turn.events.flatMap(event => event.type === 'step.started' ? [event.data.modelId] : []))];
      if (process.env.XENTROPY_EVE_MODE === 'live' && (measurement.observedModels.length === 0
          || measurement.observedModels.some(model => /mock|fixture/i.test(model)
            || !(model === measurement.model || model.endsWith(`/${measurement.model}`))))) {
        measurement.error = 'model_provenance_mismatch';
      }
      const result = turn.events.findLast(event => event.type === 'result.completed');
      const actual = result?.type === 'result.completed' ? result.data.result : undefined;
      measurement.outcome = grade(request.component, actual, testCase.expected);
      measurement.usage = turn.events.findLast(event => event.type === 'session.waiting')?.data.usage ?? null;
    } catch {
      // CLI artifacts retain framework diagnostics; this measurement contains no exception text.
      measurement.error = 'execution_failed';
    } finally {
      measurement.durationMs = performance.now() - started;
      t.log(JSON.stringify(measurement));
    }
    t.check(measurement.error, equals(null));
    t.check(measurement.outcome, equals({ contractValid: true, behaviorCorrect: true }));
    if (turn) {
      turn.expectOk();
      turn.eventsSatisfy('At most three model steps', events => events.filter(event => event.type === 'step.started').length <= 3);
      for (const tool of ['bash', 'read_file', 'write_file', 'web_fetch', 'web_search', 'agent']) turn.notCalledTool(tool);
    }
  },
}));
