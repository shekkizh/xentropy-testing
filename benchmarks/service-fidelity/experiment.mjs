import { digest } from './lib.mjs';

export const ARMS = Object.freeze(['one-shot', 'edit-only', 'agent']);
export const PROTOCOL_VERSION = '2.0.0';
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const boundedInteger = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const identity = ({ arm, task, attempt, seed }) => JSON.stringify([arm, task, attempt, seed]);
const preparationIdentity = row => identity({ ...row, seed: null });
const passed = row => row.outcomes.every(outcome => outcome.status === 'passed');

/** This file is saved before inference. Every arm receives the same task and budget. */
export function createPlan({ tasks, suiteHash, model, reasoningEffort, seeds, attempts = 3,
  prepareSeconds = 240, maxOutputTokens = 32000, maxModelCalls = 80, purpose = 'pilot', calibration = null }) {
  const plan = {
    schemaVersion: 2, protocolVersion: PROTOCOL_VERSION, purpose,
    model, reasoningEffort, suiteHash, arms: [...ARMS], seeds, attempts, calibration,
    budget: { prepareSeconds, maxOutputTokens, maxModelCalls, serviceTier: 'default' },
    tasks: tasks.map(({ id, hash, promptHash, scenarios }) => ({ id, hash, promptHash, scenarios })),
    jobs: [],
  };
  // Rotate the first arm to avoid consistently giving one arm a time-of-day advantage.
  for (let attempt = 1; attempt <= attempts; attempt++) {
    for (const [index, task] of plan.tasks.entries()) {
      for (let offset = 0; offset < ARMS.length; offset++) {
        plan.jobs.push({ task: task.id, attempt, arm: ARMS[(index + attempt - 1 + offset) % ARMS.length] });
      }
    }
  }
  plan.id = digest(plan);
  validatePlan(plan);
  return plan;
}

export function validatePlan(plan) {
  const { id, ...content } = plan ?? {};
  if (id !== digest(content) || plan.schemaVersion !== 2 || plan.protocolVersion !== PROTOCOL_VERSION
    || !['pilot', 'decision'].includes(plan.purpose) || !equal(plan.arms, ARMS)
    || !/^[A-Za-z0-9_.:-]{1,128}$/.test(plan.model ?? '')
    || !['low', 'medium', 'high', 'xhigh', 'max'].includes(plan.reasoningEffort)
    || !/^[a-f0-9]{64}$/.test(plan.suiteHash ?? '')
    || !boundedInteger(plan.attempts, 1, 10)
    || !boundedInteger(plan.budget?.prepareSeconds, 30, 1800)
    || !boundedInteger(plan.budget?.maxOutputTokens, 1024, 128000)
    || !boundedInteger(plan.budget?.maxModelCalls, 2, 100)
    || plan.budget.serviceTier !== 'default'
    || !Array.isArray(plan.seeds) || !plan.seeds.length || plan.seeds.length > 20
    || plan.seeds.some(seed => !/^[A-Za-z0-9_-]{1,64}$/.test(seed))
    || new Set(plan.seeds).size !== plan.seeds.length
    || !Array.isArray(plan.tasks) || !plan.tasks.length
    || new Set(plan.tasks.map(task => task.id)).size !== plan.tasks.length) throw new Error('Invalid or modified experiment plan');
  if (plan.purpose === 'decision' && (plan.attempts < 3 || plan.seeds.length < 2)) throw new Error('Decision plans require at least three independent preparations and two grading seeds');
  if (plan.purpose === 'decision' && (!plan.calibration || !/^[a-f0-9]{64}$/.test(plan.calibration.reportHash ?? '')
    || plan.calibration.suiteHash !== plan.suiteHash || !equal(plan.calibration.seeds, plan.seeds)
    || !equal(plan.calibration.taskHashes, plan.tasks.map(task => ({ id: task.id, hash: task.hash }))))) throw new Error('Decision plans require matching positive and mutation calibration evidence');
  for (const task of plan.tasks) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(task.id) || !/^[a-f0-9]{64}$/.test(task.hash)
      || !/^[a-f0-9]{64}$/.test(task.promptHash) || !Array.isArray(task.scenarios) || !task.scenarios.length
      || new Set(task.scenarios.map(s => s.id)).size !== task.scenarios.length
      || task.scenarios.some(s => typeof s.id !== 'string' || !s.id || typeof s.category !== 'string' || !s.category)) throw new Error('Invalid planned task');
  }
  const expected = plan.tasks.flatMap(task => Array.from({ length: plan.attempts }, (_, index) => index + 1)
    .flatMap(attempt => ARMS.map(arm => preparationIdentity({ task: task.id, attempt, arm }))));
  const actual = plan.jobs?.map(preparationIdentity) ?? [];
  if (actual.length !== expected.length || new Set(actual).size !== actual.length || expected.some(key => !actual.includes(key))) throw new Error('Plan omits or duplicates preparations');
  return plan;
}

export function validateCalibration(report, tasks, seeds, suiteHash, expectedMutations) {
  if (report.mode !== 'calibrate' || !report.finishedAt || report.suiteHash !== suiteHash
    || !equal(report.seeds, seeds) || report.attempts !== 1
    || !equal(report.tasks.map(task => ({ id: task.id, hash: task.hash })), tasks.map(task => ({ id: task.id, hash: task.hash })))) throw new Error('Calibration must match current tasks, harness and planned seeds');
  const expected = tasks.flatMap(task => seeds.map(seed => `${task.id}/${seed}`));
  const seen = new Set();
  for (const row of report.rows) {
    const key = `${row.task}/${row.seed}`, task = tasks.find(task => task.id === row.task);
    if (!expected.includes(key) || seen.has(key) || !task || row.outcomes.length !== task.scenarios.length
      || row.outcomes.some((o, i) => o.status !== 'passed' || o.id !== task.scenarios[i].id || o.category !== task.scenarios[i].category)) throw new Error('Every oracle workflow must pass exactly once');
    seen.add(key);
    const required = expectedMutations[row.task];
    if (!required?.length || !Array.isArray(row.mutations) || row.mutations.length !== required.length
      || new Set(row.mutations.map(m => m.id)).size !== required.length
      || required.some(id => !row.mutations.some(m => m.id === id && m.hits > 0 && m.killed === true
        && m.outcomes?.some(o => o.status === 'failed')))) throw new Error('Every declared mutation must be triggered and detected');
  }
  if (seen.size !== expected.length || !report.references?.length
    || report.references.some(reference => !/^[a-f0-9]{64}$/.test(reference.binarySha256 ?? '') || !reference.observedVersion)) throw new Error('Calibration evidence is incomplete');
  return { reportHash: digest(report), suiteHash, seeds, taskHashes: tasks.map(task => ({ id: task.id, hash: task.hash })) };
}

/** Counts independent candidate preparations; extra seeds never inflate this denominator. */
export function compareReports(plan, reports) {
  validatePlan(plan);
  const reasons = [];
  const preparations = new Map(), rows = new Map(), observedModels = new Set(), observedServiceTiers = new Set();
  for (const report of reports) {
    if (report.planId !== plan.id || report.suiteHash !== plan.suiteHash || report.model !== plan.model
      || report.reasoningEffort !== plan.reasoningEffort || !equal(report.budget, plan.budget)
      || !equal(report.tasks.map(({ id, hash, promptHash, scenarios }) => ({ id, hash, promptHash, scenarios })), plan.tasks)) {
      throw new Error('Reports must match the frozen plan, model, reasoning, budgets, prompts and task/harness hashes');
    }
    if (!report.finishedAt) reasons.push('unfinished_report');
    for (const preparation of report.preparations) {
      const key = preparationIdentity(preparation);
      if (preparations.has(key)) throw new Error('Duplicate preparation evidence');
      if (!plan.jobs.some(job => preparationIdentity(job) === key)) throw new Error('Unplanned preparation evidence');
      if (!['completed', 'failed'].includes(preparation.state)) throw new Error('Invalid preparation state');
      if (preparation.model !== undefined && preparation.model !== plan.model) throw new Error('Preparation used a different requested model');
      const task = plan.tasks.find(task => task.id === preparation.task);
      if (preparation.promptHash !== undefined && preparation.promptHash !== task.promptHash) throw new Error('Preparation used a different public prompt');
      if (preparation.state === 'completed' && preparation.promptHash !== task.promptHash) reasons.push('missing_prompt_provenance');
      if (preparation.cleanup !== 'stopped') reasons.push('unconfirmed_cleanup');
      if (preparation.state === 'completed' && (!preparation.observedModels?.length || !preparation.bundleHash || preparation.model !== plan.model)) reasons.push('missing_model_or_candidate_provenance');
      for (const model of preparation.observedModels ?? []) {
        if (model !== plan.model && !(typeof model === 'string' && model.startsWith(plan.model + '-') && /^\d{4}-\d{2}-\d{2}$/.test(model.slice(plan.model.length + 1)))) reasons.push('model_provenance_mismatch');
        observedModels.add(model);
      }
      for (const tier of preparation.observedServiceTiers ?? []) observedServiceTiers.add(tier);
      if (preparation.state === 'completed' && !preparation.observedServiceTiers?.length) reasons.push('missing_service_tier_provenance');
      preparations.set(key, preparation);
    }
    for (const row of report.rows) {
      const key = identity(row);
      if (rows.has(key)) throw new Error('Duplicate grading evidence');
      const task = plan.tasks.find(task => task.id === row.task);
      if (!task || !ARMS.includes(row.arm) || !boundedInteger(row.attempt, 1, plan.attempts) || !plan.seeds.includes(row.seed)
        || !Array.isArray(row.outcomes) || row.outcomes.length !== task.scenarios.length
        || row.outcomes.some((outcome, index) => outcome.id !== task.scenarios[index].id || outcome.category !== task.scenarios[index].category
          || !['passed', 'failed', 'timeout', 'preparation_failed', 'infrastructure_error'].includes(outcome.status))) throw new Error('Invalid or incomplete workflow evidence');
      if (row.outcomes.some(outcome => outcome.status === 'infrastructure_error')) reasons.push('infrastructure_failure');
      if (row.executed && row.cleanup !== 'stopped') reasons.push('unconfirmed_cleanup');
      if (row.checkpoint) {
        const checkpoint = row.checkpoint;
        if (checkpoint.outcomes?.length !== task.scenarios.length || checkpoint.outcomes.some((outcome, index) => outcome.id !== task.scenarios[index].id
          || outcome.category !== task.scenarios[index].category || !['passed', 'failed', 'timeout', 'infrastructure_error'].includes(outcome.status))) throw new Error('Invalid checkpoint evidence');
        if (checkpoint.cleanup !== 'stopped') reasons.push('unconfirmed_cleanup');
        if (checkpoint.outcomes.some(outcome => outcome.status === 'infrastructure_error')) reasons.push('checkpoint_infrastructure_failure');
      }
      rows.set(key, row);
    }
  }
  const candidates = plan.jobs.map(job => {
    const preparation = preparations.get(preparationIdentity(job));
    const trials = plan.seeds.map(seed => rows.get(identity({ ...job, seed })));
    if (!preparation || trials.some(row => !row)) reasons.push('missing_planned_evidence');
    if (preparation) {
      for (const row of trials.filter(Boolean)) {
        if (preparation.state !== 'completed' && passed(row)) throw new Error('Failed preparation cannot receive primary success');
        if (row.executed && (!preparation.bundleHash || row.candidateHash !== preparation.bundleHash)) throw new Error('Grading did not use the frozen candidate');
        if (row.checkpoint && (!preparation.bundleHash || row.checkpoint.candidateHash !== preparation.bundleHash || preparation.state === 'completed')) throw new Error('Invalid checkpoint candidate provenance');
        if (passed(row) && row.executed !== true) throw new Error('Unexecuted assertions cannot receive success');
      }
    }
    return { ...job, prepared: preparation?.state === 'completed', complete: Boolean(preparation && trials.every(Boolean)),
      success: Boolean(preparation?.state === 'completed' && trials.every(row => row?.executed && passed(row))),
      executedWorkflows: trials.reduce((n, row) => n + (row?.executed ? row.outcomes.length : 0), 0),
      checkpoint: trials.filter(row => row?.checkpoint).map(row => ({ seed: row.seed, passed: passed(row.checkpoint), outcomes: row.checkpoint.outcomes })),
    };
  });
  if (observedModels.size > 1) reasons.push('observed_model_drift');
  if (!observedModels.size) reasons.push('missing_observed_model');
  if (observedServiceTiers.size > 1 || [...observedServiceTiers].some(tier => tier !== plan.budget.serviceTier)) reasons.push('service_tier_drift');
  if (plan.purpose !== 'decision') reasons.push('pilot_only');
  const arms = ARMS.map(arm => {
    const selected = candidates.filter(candidate => candidate.arm === arm);
    return { arm, plannedPreparations: selected.length, recordedPreparations: selected.filter(c => c.complete).length,
      completedPreparations: selected.filter(c => c.prepared).length, successfulCandidates: selected.filter(c => c.success).length,
      strictAllSeedSuccessRate: selected.filter(c => c.success).length / selected.length,
      executedWorkflows: selected.reduce((n, c) => n + c.executedWorkflows, 0),
      tasks: plan.tasks.map(task => {
        const group = selected.filter(c => c.task === task.id);
        return { task: task.id, attempts: group.length, successes: group.filter(c => c.success).length,
          completionRate: group.filter(c => c.prepared).length / group.length,
          strictAllSeedSuccessRate: group.filter(c => c.success).length / group.length };
      }),
    };
  });
  const pairs = [['agent', 'one-shot'], ['agent', 'edit-only'], ['edit-only', 'one-shot']].map(([left, right]) => {
    const differences = candidates.filter(c => c.arm === left).map(a => {
      const b = candidates.find(c => c.arm === right && c.task === a.task && c.attempt === a.attempt);
      return { task: a.task, attempt: a.attempt, delta: Number(a.success) - Number(b.success) };
    });
    return { left, right, pairs: differences.length, leftOnly: differences.filter(d => d.delta === 1).length,
      rightOnly: differences.filter(d => d.delta === -1).length,
      meanSuccessDifference: differences.reduce((sum, d) => sum + d.delta, 0) / differences.length,
      byTask: plan.tasks.map(task => ({ task: task.id, differences: differences.filter(d => d.task === task.id).map(d => d.delta) })) };
  });
  return { planId: plan.id, purpose: plan.purpose, comparisonEligible: reasons.length === 0,
    ineligibilityReasons: [...new Set(reasons)], arms, pairs, candidates, observedModels: [...observedModels], observedServiceTiers: [...observedServiceTiers],
    costUsd: null, costPerSuccessfulCandidateUsd: null,
    interpretation: 'Descriptive paired results on these task contracts. Seeds are repeated tests of one candidate, not independent preparations. No general winner or cost advantage is inferred.' };
}
