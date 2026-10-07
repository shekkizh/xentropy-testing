import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARMS, createPlan, validatePlan, validateCalibration, compareReports } from '../experiment.mjs';
import { digest } from '../lib.mjs';
import { executeExperiment, parseArgs } from '../run.mjs';

const tasks = [{ id: 'service', hash: digest('task'), promptHash: digest('prompt'),
  scenarios: [{ id: 'state', category: 'state' }, { id: 'wire', category: 'protocol' }] }];
const seeds = ['one', 'two'], suiteHash = digest('harness');
const calibration = { reportHash: digest('controls'), suiteHash, seeds, taskHashes: tasks.map(({ id, hash }) => ({ id, hash })) };
const plan = (overrides = {}) => createPlan({ tasks, seeds, suiteHash, model: 'test-model', reasoningEffort: 'high',
  purpose: 'decision', calibration, attempts: 3, ...overrides });
const outcomes = status => tasks[0].scenarios.map(s => ({ ...s, status, durationMs: 1 }));
function evidence(p) {
  return { planId: p.id, suiteHash: p.suiteHash, tasks: p.tasks, model: p.model, reasoningEffort: p.reasoningEffort,
    budget: p.budget, finishedAt: '2026-10-07T00:00:00Z',
    preparations: p.jobs.map(job => ({ ...job, state: 'completed', model: p.model, promptHash: tasks[0].promptHash, bundleHash: digest('candidate'), observedModels: [p.model], observedServiceTiers: ['default'], cleanup: 'stopped' })),
    rows: p.jobs.flatMap(job => p.seeds.map(seed => ({ ...job, seed, executed: true, cleanup: 'stopped', candidateHash: digest('candidate'), outcomes: outcomes('passed') }))) };
}

test('frozen plans balance arms and require calibrated repeated decision experiments', () => {
  const p = plan();
  assert.equal(validatePlan(p), p);
  assert.equal(p.jobs.length, 9);
  for (let attempt = 1; attempt <= 3; attempt++) assert.deepEqual(new Set(p.jobs.filter(job => job.attempt === attempt).map(job => job.arm)), new Set(ARMS));
  assert.deepEqual([p.jobs[0].arm, p.jobs[3].arm, p.jobs[6].arm], ARMS);
  assert.throws(() => plan({ attempts: 1 }), /three independent/);
  assert.throws(() => plan({ calibration: null }), /calibration/);
  const changed = structuredClone(p); changed.budget.prepareSeconds++;
  assert.throws(() => validatePlan(changed), /modified/);
  assert.throws(() => parseArgs(['experiment', '--plan', '/tmp/p', '--out', '/tmp/o', '--model', 'different']), /override/);
  assert.throws(() => parseArgs(['run', '--adapter', 'controlled', '--model', 'test-model', '--arm', 'agent', '--reasoning-effort', 'high', '--prepare-seconds', 'Infinity', '--out', '/tmp/o']), /budget/);
});

test('comparison counts candidates, rejects incompatible evidence and never counts seeds as solutions', () => {
  const p = plan(), report = evidence(p), result = compareReports(p, [report]);
  assert.equal(result.comparisonEligible, true);
  assert.equal(result.arms[0].plannedPreparations, 3);
  assert.equal(result.arms[0].successfulCandidates, 3);
  assert.equal(result.arms[0].executedWorkflows, 12);
  assert.equal(result.pairs[0].pairs, 3);
  assert.equal(result.costUsd, null);
  for (const mutate of [r => r.suiteHash = digest('other'), r => r.reasoningEffort = 'low', r => r.budget.maxOutputTokens++,
    r => r.tasks[0].hash = digest('different task'), r => r.tasks[0].promptHash = digest('different prompt')]) {
    const changed = structuredClone(report); mutate(changed);
    assert.throws(() => compareReports(p, [changed]), /frozen plan/);
  }
  assert.throws(() => compareReports(p, [report, report]), /Duplicate/);
  const missing = structuredClone(report); missing.rows.pop();
  assert.equal(compareReports(p, [missing]).comparisonEligible, false);
  const wrongSeed = structuredClone(report); wrongSeed.rows[0].seed = 'unpaired';
  assert.throws(() => compareReports(p, [wrongSeed]), /workflow evidence/);
  const short = structuredClone(report); short.rows[0].outcomes.pop();
  assert.throws(() => compareReports(p, [short]), /workflow evidence/);
});

test('unexecuted passes, candidate drift, model drift and cleanup uncertainty cannot support a claim', () => {
  const p = plan(), report = evidence(p);
  const unexecuted = structuredClone(report); unexecuted.rows[0].executed = false;
  assert.throws(() => compareReports(p, [unexecuted]), /Unexecuted/);
  const changed = structuredClone(report); changed.rows[0].candidateHash = digest('swapped candidate');
  assert.throws(() => compareReports(p, [changed]), /frozen candidate/);
  const model = structuredClone(report); model.preparations[0].observedModels = ['other-model'];
  assert.ok(compareReports(p, [model]).ineligibilityReasons.includes('observed_model_drift'));
  const cleanup = structuredClone(report); cleanup.rows[0].cleanup = 'unconfirmed';
  assert.ok(compareReports(p, [cleanup]).ineligibilityReasons.includes('unconfirmed_cleanup'));
  const prompt = structuredClone(report); prompt.preparations[0].promptHash = digest('different');
  assert.throws(() => compareReports(p, [prompt]), /different public prompt/);
  const missingPrompt = structuredClone(report); delete missingPrompt.preparations[0].promptHash;
  assert.ok(compareReports(p, [missingPrompt]).ineligibilityReasons.includes('missing_prompt_provenance'));
  const tier = structuredClone(report); tier.preparations[0].observedServiceTiers = ['priority'];
  assert.ok(compareReports(p, [tier]).ineligibilityReasons.includes('service_tier_drift'));
});

test('grading exceptions retain the entire failed matrix and source drift preserves a provisional report', async () => {
  const p = plan({ purpose: 'pilot', attempts: 1 }), bundle = [{ path: 'server.mjs', content: 'fixture' }];
  const prepare = async (task, adapter, model) => ({ state: 'completed', model, promptHash: task.promptHash,
    bundle, bundleHash: digest(bundle), cleanup: 'stopped', observedModels: [model], observedServiceTiers: ['default'] });
  const directory = await mkdtemp(join(tmpdir(), 'fidelity-errors-'));
  const originalLog = console.log; console.log = () => {};
  try {
    const report = await executeExperiment(p, tasks, directory, { prepare, async assertSources() {}, async grade() { throw Error('offline failure'); } });
    assert.equal(report.rows.length, 6);
    assert.ok(report.rows.every(row => row.outcomes.every(o => o.status === 'infrastructure_error')));
    assert.ok(report.summary.ineligibilityReasons.includes('infrastructure_failure'));
  } finally { console.log = originalLog; await rm(directory, { recursive: true, force: true }); }
  const driftDirectory = await mkdtemp(join(tmpdir(), 'fidelity-drift-'));
  let checks = 0;
  try {
    await assert.rejects(executeExperiment(p, tasks, driftDirectory, { prepare,
      async assertSources() { if (++checks === 2) throw Error('source drift'); },
      async grade() { assert.fail('drift must prevent grading'); } }), /source drift/);
    const retained = JSON.parse(await readFile(join(driftDirectory, 'report.json'), 'utf8'));
    assert.equal(retained.preparations.length, 1);
    assert.equal(retained.finishedAt, undefined);
    assert.equal(retained.summary.comparisonEligible, false);
  } finally { await rm(driftDirectory, { recursive: true, force: true }); }
});

test('calibration requires all positive checks and every distinct targeted mutation', () => {
  const report = { mode: 'calibrate', finishedAt: 'now', suiteHash, seeds, attempts: 1, tasks,
    references: [{ binarySha256: digest('binary'), observedVersion: 'reference 1.0' }],
    rows: seeds.map(seed => ({ task: 'service', seed, outcomes: outcomes('passed'),
      mutations: ['wrong-wire', 'wrong-state'].map(id => ({ id, hits: 1, killed: true, outcomes: outcomes('failed') })) })) };
  const expected = { service: ['wrong-wire', 'wrong-state'] };
  assert.equal(validateCalibration(report, tasks, seeds, suiteHash, expected).reportHash, digest(report));
  for (const mutate of [r => r.rows.pop(), r => r.rows[0].mutations.pop(), r => r.rows[0].mutations[0].hits = 0,
    r => r.rows[0].outcomes[0].status = 'failed']) {
    const broken = structuredClone(report); mutate(broken);
    assert.throws(() => validateCalibration(broken, tasks, seeds, suiteHash, expected));
  }
});

test('timeout checkpoint is retained and graded without replacing the failed primary denominator', async () => {
  const p = plan({ purpose: 'pilot', attempts: 1 });
  const directory = await mkdtemp(join(tmpdir(), 'fidelity-experiment-'));
  const bundle = [{ path: 'server.mjs', content: 'offline fixture, never executed' }], calls = [];
  const originalLog = console.log; console.log = () => {};
  try {
    const report = await executeExperiment(p, tasks, directory, {
      async assertSources() {},
      async prepare(task, adapter, model, output, settings) {
        calls.push(settings.arm);
        if (settings.arm === 'agent') throw new Error('synthetic setup failure');
        return { state: settings.arm === 'one-shot' ? 'failed' : 'completed',
          errorCode: settings.arm === 'one-shot' ? 'prepare_timeout' : null,
          bundle, bundleHash: digest(bundle), cleanup: 'stopped', model, promptHash: task.promptHash, observedModels: [model], observedServiceTiers: ['default'] };
      },
      async grade() { return { outcomes: outcomes('passed'), executed: true, cleanup: 'stopped' }; },
    });
    assert.deepEqual(calls, ARMS);
    assert.equal(report.rows.length, 6);
    const timeout = report.rows.find(row => row.arm === 'one-shot');
    assert.equal(timeout.executed, false);
    assert.ok(timeout.outcomes.every(outcome => outcome.status === 'preparation_failed'));
    assert.ok(timeout.checkpoint.outcomes.every(outcome => outcome.status === 'passed'));
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'service-1-one-shot/candidate.json'))), bundle);
    assert.equal(report.summary.arms.find(arm => arm.arm === 'one-shot').strictAllSeedSuccessRate, 0);
    assert.equal(report.summary.arms.find(arm => arm.arm === 'edit-only').strictAllSeedSuccessRate, 1);
    assert.ok(report.summary.ineligibilityReasons.includes('infrastructure_failure'));
  } finally { console.log = originalLog; await rm(directory, { recursive: true, force: true }); }
});
