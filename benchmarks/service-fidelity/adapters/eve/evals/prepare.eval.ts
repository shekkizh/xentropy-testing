import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defineEval, type EveEvalLiveTurn, type EveEvalSession, type EveEvalTurn } from 'eve/evals';
import { equals } from 'eve/evals/expect';
import { measureTurn, validateRequest } from '../lib/protocol.mjs';
import { writeTraceEvidence } from '../lib/traces.mjs';

export default defineEval({
  description: 'Prepare one service simulation in an existing isolated sandbox',
  async test(t) {
    const request = validateRequest(JSON.parse(await readFile(process.env.FIDELITY_EVE_REQUEST!, 'utf8')));
    const started = performance.now();
    let session: EveEvalSession | undefined;
    let live: EveEvalLiveTurn | undefined;
    let turn: EveEvalTurn | undefined;
    let errorCode: string | null = null;
    let checkpoint = Promise.resolve();
    const output = process.env.FIDELITY_EVE_RESULT!;
    const evidence = join(dirname(output), 'evidence');
    await writeTraceEvidence(evidence, { events: [], prompt: request.prompt, model: request.model, errorCode: 'incomplete_turn' });
    // Preserve observations if the outer launcher must kill the evaluator.
    const timer = setInterval(() => {
      if (!live) return;
      const partial = measureTurn({ model: request.model, events: live.events,
        durationMs: performance.now() - started, errorCode: 'incomplete_turn' });
      checkpoint = checkpoint.then(async () => {
        await writeTraceEvidence(evidence, { events: live!.events, prompt: request.prompt, model: request.model, errorCode: 'incomplete_turn' });
        await writeFile(`${output}.tmp`, `${JSON.stringify(partial)}\n`, { mode: 0o600 });
        await rename(`${output}.tmp`, output);
      }).catch(() => { /* The final write still determines whether a result is available. */ });
    }, 1000);
    try {
      session = await t.session();
      // One preparation turn, with freeform output and the shared benchmark prompt.
      live = await session.start(request.prompt);
      turn = await live.result();
    } catch {
      errorCode = t.signal.aborted ? 'timeout' : 'execution_failed';
    } finally {
      clearInterval(timer);
      await checkpoint;
      const result = measureTurn({ model: request.model, turn,
        events: turn?.events ?? live?.events ?? session?.events ?? [], durationMs: performance.now() - started, errorCode });
      await writeTraceEvidence(evidence, { events: turn?.events ?? live?.events ?? session?.events ?? [],
        prompt: request.prompt, model: request.model, turn: turn ? { message: turn.message } : undefined, errorCode: result.errorCode });
      await writeFile(`${output}.tmp`, `${JSON.stringify(result)}\n`, { mode: 0o600 });
      await rename(`${output}.tmp`, output);
      t.check(result.state, equals('completed'));
    }
  },
});
