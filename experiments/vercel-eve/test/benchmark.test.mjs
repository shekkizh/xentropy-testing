import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { simulationPrompt } from '@xentropy/core';
import { componentRequest, grade } from '../lib/benchmark.mjs';
import { fixtureResponse } from '../lib/fixture.mjs';

test('provider input exactly matches core; test expectations stay outside it', async () => {
  const input = { sku: 'WIDGET-1', quantity: 2 };
  const request = await componentRequest(input);
  assert.deepEqual({ prompt: request.prompt, outputSchema: request.outputSchema }, simulationPrompt(request.component, input));
  assert.ok(!request.prompt.includes('behaviorCorrect'));
  const actual = JSON.parse(fixtureResponse({ lastUserMessage: request.prompt, tools: [] }));
  assert.deepEqual(grade(request.component, actual, { status: 200, body: { sku: 'WIDGET-1', subtotalCents: 5000, currency: 'USD' } }), { contractValid: true, behaviorCorrect: true });
});

test('wrong status/body pairing and schema-valid wrong arithmetic fail independently', async () => {
  const request = await componentRequest({ sku: 'WIDGET-1', quantity: 2 });
  const expected = { status: 200, body: { sku: 'WIDGET-1', subtotalCents: 5000, currency: 'USD' } };
  assert.deepEqual(grade(request.component, { status: 200, body: { error: 'unknown_sku' } }, expected), { contractValid: false, behaviorCorrect: false });
  assert.deepEqual(grade(request.component, { status: 200, body: { ...expected.body, subtotalCents: 1 } }, expected), { contractValid: true, behaviorCorrect: false });
  assert.equal(grade(request.component, { ...expected, extra: true }, expected).contractValid, false);
});

test('invalid input is rejected before any provider call', async () => {
  await assert.rejects(componentRequest({ sku: 'WIDGET-1', quantity: 0 }), /contract/);
});

for (const override of [{ NODE_ENV: 'test' }, { EVE_MOCK_AUTHORED_MODELS: '1' }]) {
  test(`live launcher refuses mock substitution: ${Object.keys(override)[0]}`, () => {
    const result = spawnSync(process.execPath, ['scripts/live.mjs'], {
      encoding: 'utf8', env: { ...process.env, OPENAI_API_KEY: 'fixture-placeholder', XENTROPY_EVE_MODEL: 'fixture-model', ...override },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /refuses/);
  });
}

test('relocated historical pricing fixture preserves every measured prompt and schema hash', async () => {
  const cases = JSON.parse(await readFile('evals/data/pricing.json', 'utf8'));
  const evidence = JSON.parse(await readFile('../results/2026-10-05.json', 'utf8'));
  for (const testCase of cases) {
    const request = await componentRequest(testCase.input);
    for (const provider of ['codex', 'eve']) {
      const measured = evidence.comparison[provider].find(record => record.case === testCase.id);
      assert.ok(measured, `Missing ${provider} measurement for ${testCase.id}`);
      assert.equal(request.component.revision, measured.revision);
      assert.equal(request.promptHash, measured.promptHash);
      assert.equal(request.schemaHash, measured.schemaHash);
    }
  }
});
