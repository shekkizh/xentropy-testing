import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Catalog, saveJson } from './storage.js';
import { loadWorkspace, type WorkspaceBundle as CoreWorkspaceBundle } from '@xentropy/core';
import { baseWorkflow, validateBench, resolveCase, type BenchWorkflow } from './test-bench.js';

export type WorkspaceBundle = Omit<CoreWorkspaceBundle, 'workflow'> & { workflow: BenchWorkflow };
export function validateBundle(value: unknown): asserts value is WorkspaceBundle {
  const bundle = value as WorkspaceBundle;
  validateBench(bundle.workflow);
  loadWorkspace({ ...bundle, workflow: baseWorkflow(bundle.workflow) });
  for (const testCase of bundle.workflow.testCases ?? []) loadWorkspace({ ...bundle, workflow: resolveCase(bundle.workflow, testCase) });
}
export async function stageBundle(root: string, bundle: WorkspaceBundle) {
  validateBundle(bundle);
  const stage = join(root, `.workspace-${randomUUID()}`);
  const catalog = new Catalog(join(stage, 'components'));
  await mkdir(stage, { recursive: true, mode: 0o700 });
  try {
    await catalog.init();
    for (const pkg of bundle.components) await catalog.save(pkg);
    for (const step of bundle.workflow.steps) {
      const component = await catalog.load(step.component);
      if (step.mode !== 'simulate' && !component.definition.real) throw new Error(`Configure a real endpoint for ${step.component}, or select simulate.`);
      if (step.scenario && !Object.hasOwn(component.definition.scenarios ?? {}, step.scenario)) throw new Error(`Unknown scenario for ${step.component}: ${step.scenario}`);
      if (!component.responses.has(step.expect.status)) throw new Error(`Undeclared expected status for ${step.component}: ${step.expect.status}`);
      for (const binding of Object.values(step.bindings ?? {})) {
        const upstream = bundle.workflow.steps.find(s => s.id === binding.step)!;
        const source = await catalog.load(upstream.component);
        const schema = source.definition.operation.responses[String(upstream.expect.status)];
        const properties = schema?.properties as Record<string, unknown> | undefined;
        if (properties && !Object.hasOwn(properties, binding.field) && schema.additionalProperties === false) throw new Error(`Binding field is not in the upstream contract: ${binding.step}.${binding.field}`);
      }
    }
    return { stage, catalog };
  } catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
}
export async function importWorkspace(root: string, bundle: WorkspaceBundle) {
  const { stage } = await stageBundle(root, bundle);
  const destination = join(root, 'components');
  const backup = join(stage, 'previous-components');
  let moved = false;
  let committed = false;
  try {
    await rename(destination, backup); moved = true;
    try {
      await rename(join(stage, 'components'), destination);
      await saveJson(join(root, 'workflow.json'), bundle.workflow);
      committed = true;
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      await rename(backup, destination); moved = false;
      throw error;
    }
  } finally {
    // Keep the backup if recovery itself failed, rather than delete user data.
    if (!moved || committed) await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
  return structuredClone(bundle.workflow);
}
