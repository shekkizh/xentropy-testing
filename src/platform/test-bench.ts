import { validateWorkflow, type Workflow, type WorkflowStep } from '@xentropy/core';

export interface TestCase {
  id: string;
  name: string;
  description?: string;
  enabled?: boolean;
  stopAfterStep?: string;
  steps: Record<string, { input?: Record<string, unknown>; expect?: WorkflowStep['expect']; mode?: WorkflowStep['mode']; scenario?: string | null }>;
}
export type BenchWorkflow = Workflow & { testCases?: TestCase[] };
export function baseWorkflow(workflow: BenchWorkflow): Workflow {
  const { testCases: _cases, ...base } = structuredClone(workflow);
  validateWorkflow(base);
  return base;
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value: Record<string, unknown>, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
export function resolveCase(workflow: Workflow, testCase: TestCase): Workflow {
  const result = baseWorkflow(workflow);
  for (const [id, override] of Object.entries(testCase.steps)) {
    const step = result.steps.find(step => step.id === id);
    if (!step) throw new Error(`Case ${testCase.id}: unknown step ${id}.`);
    if (override.input !== undefined) step.input = structuredClone(override.input);
    if (override.expect !== undefined) step.expect = structuredClone(override.expect);
    if (override.mode !== undefined) step.mode = override.mode;
    if (override.scenario === null) delete step.scenario;
    else if (override.scenario !== undefined) step.scenario = override.scenario;
  }
  if (testCase.stopAfterStep !== undefined) {
    const index = result.steps.findIndex(step => step.id === testCase.stopAfterStep);
    if (index < 0) throw new Error(`Case ${testCase.id}: unknown final step ${testCase.stopAfterStep}.`);
    result.steps = result.steps.slice(0, index + 1);
  }
  result.name = testCase.name;
  validateWorkflow(result);
  return result;
}
export function validateCases(workflow: Workflow, value: unknown): asserts value is TestCase[] {
  if (!Array.isArray(value) || value.length > 50) throw new Error('Provide up to 50 test cases.');
  const ids = new Set<string>();
  for (const item of value) {
    if (!object(item) || !keys(item, ['id', 'name', 'description', 'enabled', 'stopAfterStep', 'steps']) || typeof item.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(item.id) || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 120 || !object(item.steps)) throw new Error('Each test case needs a unique lowercase ID, a name, and step overrides.');
    if (ids.has(item.id)) throw new Error(`Duplicate test case: ${item.id}`);
    ids.add(item.id);
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw new Error('Case enabled must be boolean.');
    if (item.description !== undefined && (typeof item.description !== 'string' || item.description.length > 2000)) throw new Error('Case descriptions support up to 2000 characters.');
    if (item.stopAfterStep !== undefined && typeof item.stopAfterStep !== 'string') throw new Error('Case final step must be a step ID.');
    for (const override of Object.values(item.steps)) {
      if (!object(override) || !keys(override, ['input', 'expect', 'mode', 'scenario']) || (override.input !== undefined && !object(override.input)) || (override.expect !== undefined && !object(override.expect)) || (override.scenario !== undefined && override.scenario !== null && typeof override.scenario !== 'string')) throw new Error('Case overrides support input, expect, mode, and scenario only.');
    }
    resolveCase(workflow, item as unknown as TestCase);
  }
}
export function validateBench(value: BenchWorkflow) {
  const base = baseWorkflow(value);
  validateCases(base, value.testCases ?? []);
  return base;
}
