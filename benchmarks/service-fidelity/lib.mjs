import { createHash } from 'node:crypto';
import { readdir, readFile, lstat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('.', import.meta.url));
export const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export async function filesIn(directory, ignored = []) {
  const files = [];
  async function visit(dir) {
    for (const name of (await readdir(dir)).sort()) {
      if (ignored.includes(name)) continue;
      const path = join(dir, name), stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new Error('Symlinks are not benchmark artifacts');
      if (stat.isDirectory()) await visit(path);
      else if (stat.isFile()) files.push({ path: relative(directory, path), content: await readFile(path, 'utf8') });
      else throw new Error('Unsupported artifact type');
    }
  }
  await visit(directory);
  return files;
}
export async function loadTasks(selection) {
  const names = (await readdir(join(ROOT, 'tasks'))).sort();
  if (selection?.some(id => !names.includes(id))) throw new Error('Unknown task ID');
  return Promise.all(names.filter(id => !selection || selection.includes(id)).map(async id => {
    const directory = join(ROOT, 'tasks', id);
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
    const { scenarios } = await import(join(directory, 'verifier.mjs'));
    if (manifest.id !== id || !scenarios?.length || new Set(scenarios.map(s => s.id)).size !== scenarios.length) throw new Error('Invalid task');
    const hash = digest(await filesIn(directory));
    return { ...manifest, directory, hash, scenarios: scenarios.map(({ id, category }) => ({ id, category })) };
  }));
}
export function validateBundle(files) {
  if (!Array.isArray(files) || !files.length || files.length > 100) throw new Error('Invalid candidate file count');
  const paths = new Set(); let bytes = 0;
  for (const file of files) {
    if (typeof file.path !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(file.path)
      || file.path.split('/').some(p => !p || p === '.' || p === '..' || p === 'node_modules')
      || resolve('/candidate', file.path) === '/candidate' || paths.has(file.path)
      || typeof file.content !== 'string') throw new Error('Invalid candidate file');
    paths.add(file.path); bytes += Buffer.byteLength(file.content);
  }
  if (bytes > 2 * 1024 * 1024 || !paths.has('server.mjs')) throw new Error('Candidate needs server.mjs and must fit in 2 MiB');
  return files.map(({ path, content }) => ({ path, content }));
}
export function failureOutcomes(task, status) {
  return task.scenarios.map(s => ({ ...s, status, durationMs: 0 }));
}
export function validateOutcomes(task, data) {
  if (!Array.isArray(data) || data.length !== task.scenarios.length) throw new Error('Missing verifier outcomes');
  return task.scenarios.map((expected, i) => {
    const actual = data[i];
    if (actual?.id !== expected.id || actual.category !== expected.category || !['passed', 'failed', 'timeout'].includes(actual.status)
      || !Number.isFinite(actual.durationMs) || actual.durationMs < 0) throw new Error('Invalid verifier outcomes');
    return { ...expected, status: actual.status, durationMs: actual.durationMs,
      ...(typeof actual.error === 'string' ? { error: actual.error.slice(0, 2000) } : {}) };
  });
}
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
export function summarize(rows, plan) {
  const taskIds = [...new Set(rows.map(row => row.task))];
  const tasks = taskIds.map(task => {
    const trials = rows.filter(row => row.task === task);
    const attempts = [...new Set(trials.map(row => row.attempt))];
    const reliable = attempts.filter(a => trials.filter(row => row.attempt === a).every(row => row.outcomes.length && row.outcomes.every(o => o.status === 'passed'))).length;
    const categories = [...new Set(trials.flatMap(row => row.outcomes.map(o => o.category)))];
    return { task, trials: trials.length, attempts: attempts.length,
      strictSuccessRate: mean(trials.map(row => Number(row.outcomes.length > 0 && row.outcomes.every(o => o.status === 'passed')))),
      allSeedSuccessRate: reliable / attempts.length,
      categoryMacroScore: mean(categories.map(c => mean(trials.map(row => {
        const outcomes = row.outcomes.filter(o => o.category === c);
        return mean(outcomes.map(o => Number(o.status === 'passed')));
      })))) };
  });
  const infra = rows.filter(row => row.outcomes.some(o => o.status === 'infrastructure_error')).length;
  const expected = plan ? plan.taskIds.flatMap(task => Array.from({ length: plan.attempts }, (_, i) => i + 1).flatMap(attempt => plan.seeds.map(seed => `${task}/${attempt}/${seed}`))) : [];
  const observed = rows.map(row => `${row.task}/${row.attempt}/${row.seed}`);
  const complete = Boolean(plan?.finalized) && expected.length === observed.length && new Set(observed).size === observed.length && expected.every(key => observed.includes(key));
  return { tasks, provisional: !complete, expectedTrials: expected.length, completedTrials: rows.length,
    strictMacroSuccessRate: mean(tasks.map(t => t.strictSuccessRate)),
    allSeedMacroSuccessRate: mean(tasks.map(t => t.allSeedSuccessRate)), categoryMacroScore: mean(tasks.map(t => t.categoryMacroScore)),
    infrastructureErrors: infra, comparisonEligible: complete && infra === 0,
    costUsd: null, costPerSuccessfulTaskUsd: null,
    costNote: 'Provider invoices and sandbox active-CPU usage are not available here. Token counts are telemetry, not billed cost.' };
}
export function preparationStatus(errorCode) {
  return ['preparation_infrastructure_failed', 'launcher_failed', 'missing_result', 'missing_sandbox_credentials',
    'missing_model_credentials', 'invalid_request', 'mocking_forbidden', 'eval_failed', 'execution_failed',
    'model_turn_failed', 'model_provenance_mismatch', 'model_api_error', 'model_transport_failed', 'missing_model_usage',
    'invalid_sandbox_adapter', 'unsupported_model_output'].includes(errorCode)
    ? 'infrastructure_error' : 'preparation_failed';
}
