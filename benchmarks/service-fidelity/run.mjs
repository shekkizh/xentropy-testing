#!/usr/bin/env node
import { Sandbox } from '@vercel/sandbox';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROOT, digest, loadTasks, filesIn, validateBundle, failureOutcomes, validateOutcomes, summarize, preparationStatus } from './lib.mjs';
import { mutationFor } from './runtime/faults.mjs';

export function parseArgs(args) {
  const [command, ...rest] = args, options = {};
  if (!['list', 'oracle', 'calibrate', 'run', 'grade'].includes(command)) throw new Error('Use list, oracle, calibrate, run, or grade. See benchmarks/service-fidelity/README.md.');
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '');
    if (!rest[i]?.startsWith('--') || !['tasks', 'seeds', 'attempts', 'adapter', 'model', 'candidate', 'out', 'valkey', 'nats'].includes(key)
      || !rest[i + 1] || rest[i + 1].startsWith('--') || key in options) throw new Error('Invalid benchmark argument');
    options[key] = rest[i + 1];
  }
  const attempts = Number(options.attempts ?? 1);
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 10) throw new Error('Attempts must be 1–10');
  const seeds = options.seeds?.split(',') ?? Array.from({ length: 3 }, () => randomBytes(8).toString('hex'));
  if (!seeds.length || seeds.length > 20 || new Set(seeds).size !== seeds.length || seeds.some(s => !/^[a-zA-Z0-9_-]{1,64}$/.test(s))) throw new Error('Use 1–20 unique alphanumeric seeds');
  if (command === 'run' && (!['codex', 'eve'].includes(options.adapter) || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(options.model ?? ''))) throw new Error('run requires --adapter codex|eve and an explicit native OpenAI --model ID');
  if (command === 'grade' && !options.candidate) throw new Error('grade requires --candidate directory');
  if (command !== 'list' && !options.out) throw new Error('Provide a new --out directory to preserve run evidence');
  return { command, ...options, attempts, seeds, taskIds: options.tasks?.split(',') };
}

function credentials() {
  const { VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId, VERCEL_PROJECT_ID: projectId } = process.env;
  if ([token, teamId, projectId].some(Boolean) && ![token, teamId, projectId].every(Boolean)) throw new Error('Set all three Vercel credential variables, or use OIDC');
  return token ? { token, teamId, projectId } : {};
}
async function execute(command, args, { cwd, timeout = 90000, env = process.env } = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: 'ignore' });
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} reject(new Error('Command timeout')); }, timeout);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Command exited ${code}`)); });
  });
}
async function freePort() {
  const server = createServer();
  await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
  const port = server.address().port;
  await new Promise(yes => server.close(yes));
  return port;
}
export async function referenceEvidence(tasks, paths) {
  const evidence = [];
  for (const project of [...new Set(tasks.map(t => t.reference.project))]) {
    const required = tasks.find(t => t.reference.project === project).reference;
    const path = paths[project === 'valkey' ? 'valkey' : 'nats'];
    if (!path) throw new Error(`Provide a local ${project} reference binary; see build-references.sh`);
    const absolute = resolve(path);
    const version = execFileSync(absolute, ['--version'], { encoding: 'utf8', timeout: 10000, maxBuffer: 4096 }).trim();
    if (!new RegExp(`(?:v=|v)${required.version.replaceAll('.', '\\.')}($|\\s)`).test(version) || (project === 'valkey' && !version.startsWith('Valkey server'))) throw new Error(`Expected ${project} ${required.version}, got ${version}`);
    evidence.push({ project, requiredVersion: required.version, requiredCommit: required.commit, path: absolute, observedVersion: version,
      binarySha256: digest(await readFile(absolute)), sourceCommitVerifiedByRunner: false });
  }
  return evidence;
}
export async function oracle(task, seed, paths, mutation) {
  const directory = await mkdtemp(join(tmpdir(), 'service-fidelity-oracle-'));
  const port = await freePort(), executable = task.protocol === 'resp2' ? paths.valkey : paths.nats;
  if (!executable) throw new Error(`Missing --${task.protocol === 'resp2' ? 'valkey' : 'nats'} reference binary`);
  const command = task.protocol === 'resp2'
    ? [resolve(executable), '--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no', '--protected-mode', 'no']
    : [resolve(executable), '-a', '127.0.0.1', '-p', String(port), '-js', '-sd', join(directory, 'store')];
  try {
    const request = { verifier: join(task.directory, 'verifier.mjs'), command, cwd: directory, port, seed, mutation, timeoutMs: task.limits.verifySeconds * 1000 };
    await writeFile(join(directory, 'request.json'), JSON.stringify(request));
    await execute(process.execPath, [join(ROOT, 'runtime/verify.mjs'), join(directory, 'request.json'), join(directory, 'result.json')], { timeout: request.timeoutMs + 5000 });
    const evidence = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));
    return { outcomes: validateOutcomes(task, evidence.outcomes), mutationHits: evidence.mutationHits };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function sandboxCommand(context, cmd, args, cwd, timeoutMs = 60000) {
  const result = await context.runCommand({ cmd, args, cwd, timeoutMs, signal: AbortSignal.timeout(timeoutMs + 5000) });
  if (result.exitCode !== 0) throw new Error('Sandbox command failed');
  return result;
}
async function stop(sandbox) {
  if (!sandbox) return 'not_created';
  try { await sandbox.stop({ signal: AbortSignal.timeout(15000) }); return 'stopped'; }
  catch { return 'unconfirmed'; }
}
async function jsonFrom(sandbox, path) {
  const buffer = await sandbox.readFileToBuffer({ path }, { signal: AbortSignal.timeout(15000) });
  if (!buffer || buffer.length > 4 * 1024 * 1024) throw new Error('Missing or oversized sandbox evidence');
  return JSON.parse(buffer.toString('utf8'));
}
async function upload(context, files, prefix) {
  // SDK creates file parents. All paths are trusted suite paths or validated bundle paths.
  await context.writeFiles(files.map(file => ({ path: join(prefix, file.path), content: Buffer.from(file.content), mode: 0o600 })), { signal: AbortSignal.timeout(30000) });
}
export async function grade(task, seed, bundle) {
  validateBundle(bundle);
  let sandbox; const started = Date.now();
  const result = { outcomes: failureOutcomes(task, 'infrastructure_error'), cleanup: 'not_created', durationMs: 0 };
  try {
    sandbox = await Sandbox.create({ image: 'vercel/sandbox/node:24', resources: { vcpus: 2 }, persistent: false,
      timeout: (task.limits.verifySeconds + 60) * 1000, networkPolicy: 'deny-all', ...credentials(), signal: AbortSignal.timeout(60000) });
    result.sandboxName = sandbox.name;
    const root = sandbox.asUser('root');
    await sandboxCommand(root, 'mkdir', ['-p', '/root/verifier', '/candidate'], '/');
    const trusted = [
      ...(await filesIn(join(ROOT, 'clients'))).map(f => ({ ...f, path: 'clients/' + f.path })),
      ...(await filesIn(task.directory)).filter(f => !f.path.startsWith('public/')).map(f => ({ ...f, path: `tasks/${task.id}/${f.path}` })),
      { path: 'verify.mjs', content: await readFile(join(ROOT, 'runtime/verify.mjs'), 'utf8') },
      { path: 'request.json', content: JSON.stringify({ verifier: `/root/verifier/tasks/${task.id}/verifier.mjs`, seed, port: 17379,
        sealed: true, command: ['node', '/candidate/server.mjs'], cwd: '/candidate', timeoutMs: task.limits.verifySeconds * 1000 }) }
    ];
    await upload(root, trusted, '/root/verifier');
    await upload(root, bundle, '/candidate');
    await sandboxCommand(root, 'chmod', ['700', '/root', '/root/verifier'], '/');
    await sandboxCommand(root, 'chown', ['-R', '65534:65534', '/candidate'], '/');
    try {
      const run = await root.runCommand({ cmd: 'node', args: ['/root/verifier/verify.mjs', '/root/verifier/request.json', '/root/verifier/result.json'],
        cwd: '/root/verifier', timeoutMs: task.limits.verifySeconds * 1000 + 5000, signal: AbortSignal.timeout(task.limits.verifySeconds * 1000 + 10000) });
      if (run.exitCode === 124 || run.exitCode === 137) result.outcomes = failureOutcomes(task, 'timeout');
      else if (run.exitCode === 0) result.outcomes = validateOutcomes(task, (await jsonFrom(root, '/root/verifier/result.json')).outcomes);
      else result.errorCode = 'verifier_process_failed';
    } catch { result.errorCode = 'verifier_transport_failed'; }
  } catch { result.errorCode = 'grading_infrastructure_failed'; }
  finally { result.cleanup = await stop(sandbox); result.durationMs = Date.now() - started; }
  return result;
}

export async function prepare(task, adapter, model, outDirectory) {
  const timeoutMs = task.limits.prepareSeconds * 1000;
  const publicFiles = await filesIn(join(task.directory, 'public'));
  const taskText = await readFile(join(task.directory, 'public/task.md'), 'utf8');
  const { workspacePreparationPrompt } = await import('../../src/platform/service-agent.ts');
  const prompt = workspacePreparationPrompt(taskText);
  if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY required');
  if (adapter === 'eve') await readFile(join(ROOT, 'adapters/eve/node_modules/eve/package.json'));
  let sandbox; const started = Date.now();
  const result = { state: 'failed', errorCode: 'preparation_infrastructure_failed', usage: null, model, adapter,
    promptHash: digest(prompt), cleanup: 'not_created', durationMs: 0 };
  try {
    sandbox = await Sandbox.create({ image: 'vercel/sandbox/node:24', resources: { vcpus: 2 }, persistent: false,
      timeout: timeoutMs + 150000, networkPolicy: adapter === 'codex' ? { allow: ['registry.npmjs.org'] } : 'deny-all',
      ...credentials(), signal: AbortSignal.timeout(60000) });
    result.sandboxName = sandbox.name;
    await sandboxCommand(sandbox.asUser('root'), 'mkdir', ['-p', '/candidate', '/agent'], '/', 30000);
    await sandboxCommand(sandbox.asUser('root'), 'chown', ['-R', '1000:1000', '/candidate', '/agent'], '/');
    await upload(sandbox, publicFiles, '/candidate');
    let evidence;
    if (adapter === 'codex') {
      await upload(sandbox, [
        { path: 'package.json', content: JSON.stringify({ type: 'module', dependencies: { '@openai/codex': '0.160.0', '@openai/codex-sdk': '0.160.0' } }) },
        { path: 'run.mjs', content: await readFile(join(ROOT, 'runtime/codex.mjs'), 'utf8') },
        { path: 'request.json', content: JSON.stringify({ prompt, model, timeoutMs }) }
      ], '/agent');
      await sandboxCommand(sandbox, 'npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], '/agent');
      await sandbox.update({ networkPolicy: { allow: { 'api.openai.com': [
        { match: { method: ['POST'], path: { regex: '^/v1/responses(?:/compact)?$' } }, transform: [{ headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, host: 'api.openai.com' } }] },
        { response: { statusCode: 403, body: 'Unavailable', contentType: 'text/plain' } }
      ] } } }, { signal: AbortSignal.timeout(15000) });
      await sandboxCommand(sandbox, 'node', ['/agent/run.mjs'], '/agent', timeoutMs + 10000);
      evidence = await jsonFrom(sandbox, '/agent/result.json');
    } else {
      const requestPath = join(outDirectory, 'eve-request.json'), resultPath = join(outDirectory, 'eve-result.json');
      await writeFile(requestPath, JSON.stringify({ prompt, model, sandboxName: sandbox.name, timeoutMs }), { mode: 0o600 });
      try { await execute(process.execPath, [join(ROOT, 'adapters/eve/run.mjs'), requestPath, resultPath], { timeout: timeoutMs + 20000 }); }
      catch { /* Read retained failure evidence when the adapter could produce it. */ }
      evidence = JSON.parse(await readFile(resultPath, 'utf8'));
    }
    if (!['completed', 'failed'].includes(evidence?.state) || evidence.model !== model) throw new Error('Invalid preparation evidence');
    Object.assign(result, { state: evidence.state, errorCode: evidence.errorCode ?? null, usage: evidence.usage ?? null,
      observedModels: evidence.observedModels ?? null, toolCalls: evidence.toolCalls ?? null, agentDurationMs: evidence.durationMs });
    if (result.state === 'completed') {
      await sandbox.writeFiles([{ path: '/tmp/export.mjs', content: Buffer.from(await readFile(join(ROOT, 'runtime/export.mjs'), 'utf8')) }]);
      await sandboxCommand(sandbox, 'node', ['/tmp/export.mjs'], '/candidate', 10000);
      result.bundle = validateBundle(await jsonFrom(sandbox, '/tmp/candidate.json'));
      result.bundleHash = digest(result.bundle);
    }
  } catch { result.state = 'failed'; result.errorCode ??= 'candidate_export_failed'; }
  finally { result.cleanup = await stop(sandbox); result.durationMs = Date.now() - started; }
  return result;
}

export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args), tasks = await loadTasks(options.taskIds);
  if (options.command === 'list') { console.log(JSON.stringify(tasks.map(({ id, title, scenarios, reference }) => ({ id, title, scenarios: scenarios.length, reference })), null, 2)); return; }
  if (!tasks.length) throw new Error('No tasks');
  if (options.command === 'grade' && tasks.length !== 1) throw new Error('grade requires exactly one --tasks ID');
  const references = ['oracle', 'calibrate'].includes(options.command) ? await referenceEvidence(tasks, options) : [];
  // Freeze imported artifacts once, so every seed observes the same candidate.
  const importedBundle = options.command === 'grade' ? validateBundle(await filesIn(resolve(options.candidate))) : null;
  const output = resolve(options.out);
  await mkdir(output, { recursive: false, mode: 0o700 });
  const report = { schemaVersion: 1, suiteVersion: '0.1.0', startedAt: new Date().toISOString(), mode: options.command,
    adapter: options.adapter ?? null, model: options.model ?? null, seeds: options.seeds, attempts: options.attempts,
    tasks: tasks.map(({ directory, ...t }) => t), references,
    suiteHash: digest({ files: await filesIn(ROOT, ['node_modules', '.eve', '.vercel', '.output', 'dist', 'artifacts', 'output', '.cache', 'evidence']),
      dependencyLock: await readFile(join(ROOT, '../../package-lock.json'), 'utf8') }),
    runtime: { image: 'vercel/sandbox/node:24', vcpus: 2, candidate: 'Node.js standard library', modelSeconds: 240, modelTokenCapEqual: false, reasoningEffort: 'adapter-default (not normalized)' },
    ...(importedBundle ? { candidateHash: digest(importedBundle), candidateFile: 'candidate.json' } : {}),
    preparations: [], rows: [] };
  if (importedBundle) await writeFile(join(output, 'candidate.json'), JSON.stringify(importedBundle));
  const save = async () => { report.summary = summarize(report.rows, { taskIds: tasks.map(t => t.id), seeds: options.seeds, attempts: options.attempts, finalized: Boolean(report.finishedAt) }); await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2)); };
  await save();
  for (const task of tasks) for (let attempt = 1; attempt <= options.attempts; attempt++) {
    let prepared;
    if (options.command === 'run') {
      const directory = join(output, `${task.id}-${attempt}`); await mkdir(directory);
      prepared = await prepare(task, options.adapter, options.model, directory);
      const { bundle, ...metadata } = prepared;
      report.preparations.push({ task: task.id, attempt, ...metadata });
      if (bundle) await writeFile(join(directory, 'candidate.json'), JSON.stringify(bundle));
      await save();
    }
    for (const seed of options.seeds) {
      let evidence;
      if (['oracle', 'calibrate'].includes(options.command)) {
        try {
          evidence = await oracle(task, seed, options);
          if (options.command === 'calibrate') {
            const mutation = mutationFor(task.id); if (!mutation) throw new Error('Missing task mutation');
            const faulty = await oracle(task, seed, options, mutation);
            evidence.mutation = { id: mutation, hits: faulty.mutationHits, killed: faulty.mutationHits > 0 && faulty.outcomes.some(o => o.status !== 'passed'), outcomes: faulty.outcomes };
          }
        }
        catch { evidence = { outcomes: failureOutcomes(task, 'infrastructure_error'), errorCode: 'oracle_execution_failed' }; }
      } else if (options.command === 'run' && prepared.state !== 'completed') {
        evidence = { outcomes: failureOutcomes(task, preparationStatus(prepared.errorCode)) };
      } else {
        const bundle = prepared?.bundle ?? importedBundle;
        evidence = await grade(task, seed, bundle);
      }
      report.rows.push({ task: task.id, attempt, seed, ...evidence });
      await save();
      console.log(`${task.id} attempt ${attempt} seed ${seed}: ${evidence.outcomes.filter(o => o.status === 'passed').length}/${task.scenarios.length}`);
    }
  }
  report.finishedAt = new Date().toISOString(); await save();
  console.log(JSON.stringify(report.summary, null, 2));
  // A partial result is evidence, but must never be mistaken for a passing run.
  if (report.summary.strictMacroSuccessRate !== 1 || (options.command === 'calibrate' && report.rows.some(row => !row.mutation?.killed))) process.exitCode = 1;
}
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
