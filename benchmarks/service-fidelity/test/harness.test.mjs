import test from 'node:test';
import assert from 'node:assert/strict';
import { digest, validateBundle, validateOutcomes, summarize, preparationStatus, loadTasks } from '../lib.mjs';
import { parseArgs, preparationCredential } from '../run.mjs';

test('candidate bundles cannot overwrite the verifier or import host symlinks', () => {
  const server = { path: 'server.mjs', content: 'import net from "node:net";' };
  assert.deepEqual(validateBundle([server]), [server]);
  for (const path of ['../root/verifier/result.json', '/root/result.json', 'a//b', '.env', 'a/./b', 'node_modules/a']) {
    assert.throws(() => validateBundle([server, { path, content: '' }]));
  }
  assert.throws(() => validateBundle([server, server]));
  assert.throws(() => validateBundle([{ path: 'server.mjs', content: 'a'.repeat(2 * 1024 * 1024 + 1) }]));
});
test('grading validates the full fixed scenario denominator', () => {
  const task = { scenarios: [{ id: 'one', category: 'state' }, { id: 'two', category: 'wire' }] };
  const data = task.scenarios.map(s => ({ ...s, status: 'passed', durationMs: 1 }));
  assert.equal(validateOutcomes(task, data).length, 2);
  assert.throws(() => validateOutcomes(task, data.slice(0, 1)));
  assert.throws(() => validateOutcomes(task, [data[0], data[0]]));
  assert.throws(() => validateOutcomes(task, data.map(s => ({ ...s, status: 'skipped' }))));
});
test('partial, duplicated and infrastructure-failed matrices cannot support comparisons', () => {
  const plan = { taskIds: ['one'], attempts: 1, seeds: ['a', 'b'], finalized: true };
  const row = seed => ({ task: 'one', attempt: 1, seed, outcomes: [{ id: 'x', category: 'state', status: 'passed' }] });
  assert.equal(summarize([row('a')], plan).comparisonEligible, false);
  assert.equal(summarize([row('a'), row('a')], plan).comparisonEligible, false);
  assert.equal(summarize([row('a'), row('b')], { ...plan, finalized: false }).comparisonEligible, false);
  const complete = summarize([row('a'), row('b')], plan);
  assert.equal(complete.comparisonEligible, true);
  assert.equal(complete.allSeedMacroSuccessRate, 1);
  assert.equal(complete.costUsd, null);
  const failed = row('b'); failed.outcomes[0].status = 'infrastructure_error';
  assert.equal(summarize([row('a'), failed], plan).comparisonEligible, false);
});
test('category and task macro averaging do not reward many easy assertions', () => {
  const rows = [{ task: 'one', attempt: 1, seed: 'a', outcomes: [
    ...Array.from({ length: 10 }, (_, id) => ({ id: String(id), category: 'easy', status: 'passed' })),
    { id: 'hard', category: 'hard', status: 'failed' }
  ] }, { task: 'two', attempt: 1, seed: 'a', outcomes: [{ id: 'pass', category: 'one', status: 'passed' }] }];
  const result = summarize(rows, { taskIds: ['one', 'two'], attempts: 1, seeds: ['a'], finalized: true });
  assert.equal(result.categoryMacroScore, 0.75);
  assert.equal(result.strictMacroSuccessRate, 0.5);
});
test('setup failures are distinct from model budget failures for both adapters', () => {
  assert.equal(preparationStatus('launcher_failed'), 'infrastructure_error');
  assert.equal(preparationStatus('preparation_infrastructure_failed'), 'infrastructure_error');
  assert.equal(preparationStatus('timeout'), 'preparation_failed');
  assert.equal(preparationStatus('execution_failed'), 'infrastructure_error');
  assert.equal(preparationStatus('model_turn_failed'), 'infrastructure_error');
  assert.equal(preparationStatus('model_provenance_mismatch'), 'infrastructure_error');
});
test('CLI rejects accidental unbounded matrices and seed duplicates', () => {
  assert.throws(() => parseArgs(['run', '--adapter', 'eve', '--model', 'm', '--attempts', '1000']));
  assert.throws(() => parseArgs(['oracle', '--out', '/tmp/x', '--seeds', 'a,a']));
  assert.throws(() => parseArgs(['run', '--adapter', 'unknown', '--model', 'm', '--out', '/tmp/x']));
  assert.equal(parseArgs(['list']).seeds.length, 3);
});
test('binary hashes are SHA-256 over bytes', () => {
  assert.equal(digest(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
test('every admitted task has source provenance, public requirements and multiple workflows', async () => {
  const tasks = await loadTasks();
  assert.equal(tasks.length, 5);
  for (const task of tasks) {
    assert.match(task.reference.commit, /^[a-f0-9]{40}$/);
    assert.ok(task.scenarios.length >= 5);
    assert.ok(task.scenarios.every(s => task.categories.includes(s.category)));
    assert.equal(task.limits.prepareSeconds, 240);
  }
});

// Gateway IDs are accepted only for the adapter that actually routes them.
test('Eve Gateway models use the Gateway credential without widening native OpenAI model validation', () => {
  const args = ['run', '--adapter', 'eve', '--model', 'zai/glm-5.3-flash', '--out', '/tmp/unused'];
  assert.equal(parseArgs(args).model, 'zai/glm-5.3-flash');
  assert.equal(preparationCredential('eve', 'zai/glm-5.3-flash'), 'AI_GATEWAY_API_KEY');
  assert.equal(preparationCredential('eve', 'gpt-6-luna'), 'OPENAI_API_KEY');
  assert.equal(preparationCredential('codex', 'gpt-6-luna'), 'OPENAI_API_KEY');
  for (const model of ['zai/glm/extra', '/glm', 'zai/', 'zai/model name', 'zai/model\n']) {
    assert.throws(() => parseArgs(['run', '--adapter', 'eve', '--model', model, '--out', '/tmp/unused']));
  }
  assert.throws(() => parseArgs(['run', '--adapter', 'codex', '--model', 'zai/glm-5.3-flash', '--out', '/tmp/unused']));
  assert.throws(() => parseArgs(['run', '--adapter', 'controlled', '--model', 'zai/glm-5.3-flash', '--out', '/tmp/unused']));
});
