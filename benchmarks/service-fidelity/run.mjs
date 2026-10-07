#!/usr/bin/env node
import { Sandbox } from '@vercel/sandbox';
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROOT, digest, loadTasks, filesIn, validateBundle, failureOutcomes, validateOutcomes, summarize, preparationStatus } from './lib.mjs';
import { mutationsFor } from './runtime/faults.mjs';
import { ARMS, createPlan, validatePlan, validateCalibration, compareReports, PROTOCOL_VERSION } from './experiment.mjs';

export function parseArgs(args) {
  const [command, ...rest] = args, options = {};
  if (!['list', 'oracle', 'calibrate', 'run', 'grade', 'plan', 'experiment', 'compare'].includes(command)) throw new Error('Use list, oracle, calibrate, run, grade, plan, experiment, or compare.');
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '');
    if (!rest[i]?.startsWith('--') || !['tasks', 'seeds', 'attempts', 'adapter', 'model', 'candidate', 'out', 'valkey', 'nats', 'arm', 'reasoning-effort', 'prepare-seconds', 'max-output-tokens', 'max-model-calls', 'purpose', 'plan', 'reports', 'calibration'].includes(key)
      || !rest[i + 1] || rest[i + 1].startsWith('--') || key in options) throw new Error('Invalid benchmark argument');
    options[key] = rest[i + 1];
  }
  const attempts = Number(options.attempts ?? (command === 'plan' ? 3 : 1));
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 10) throw new Error('Attempts must be 1–10');
  const seeds = options.seeds?.split(',') ?? Array.from({ length: 3 }, () => randomBytes(8).toString('hex'));
  if (!seeds.length || seeds.length > 20 || new Set(seeds).size !== seeds.length || seeds.some(s => !/^[a-zA-Z0-9_-]{1,64}$/.test(s))) throw new Error('Use 1–20 unique alphanumeric seeds');
  if (command === 'run' && (!['codex', 'eve', 'controlled'].includes(options.adapter) || !validModel(options.adapter, options.model))) throw new Error('run requires --adapter codex|eve|controlled and an explicit model ID; only Eve supports Gateway provider/model IDs');
  if (command === 'run' && options.adapter === 'controlled' && (!ARMS.includes(options.arm) || !options['reasoning-effort'])) throw new Error('Controlled runs require --arm and --reasoning-effort');
  if (command === 'run' && options.adapter === 'controlled') {
    const ranges = [['prepare-seconds', 240, 30, 1800], ['max-output-tokens', 32000, 1024, 128000], ['max-model-calls', 80, 2, 100]];
    if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(options['reasoning-effort']) || ranges.some(([key, fallback, min, max]) => {
      const value = Number(options[key] ?? fallback); return !Number.isSafeInteger(value) || value < min || value > max;
    })) throw new Error('Invalid controlled reasoning or budget settings');
  }
  if (['experiment', 'compare'].includes(command) && !options.plan) throw new Error('Provide a frozen --plan');
  if (command === 'compare' && !options.reports) throw new Error('Provide comma-separated --reports');
  if (['experiment', 'compare'].includes(command) && Object.keys(options).some(key => !['plan', 'out', ...(command === 'compare' ? ['reports'] : [])].includes(key))) throw new Error('Frozen experiments cannot override plan settings');
  if (options.arm && options.adapter !== 'controlled') throw new Error('--arm requires the controlled adapter');
  if (options.adapter !== 'controlled' && command === 'run' && ['reasoning-effort', 'prepare-seconds', 'max-output-tokens', 'max-model-calls'].some(key => options[key])) throw new Error('Explicit matched budgets are supported by controlled runs; native adapters retain their recorded setup defaults');
  if (command === 'grade' && !options.candidate) throw new Error('grade requires --candidate directory');
  if (command !== 'list' && !options.out) throw new Error('Provide a new --out directory to preserve run evidence');
  return { command, ...options, attempts, seeds, taskIds: options.tasks?.split(',') };
}

export function validModel(adapter, model) {
  if (typeof model !== 'string' || model.length > 128) return false;
  return /^[a-zA-Z0-9_.:-]+$/.test(model) || (adapter === 'eve' && /^[a-zA-Z0-9_.:-]+\/[a-zA-Z0-9_.:-]+$/.test(model));
}
export function preparationCredential(adapter, model) {
  return adapter === 'eve' && model.includes('/') ? 'AI_GATEWAY_API_KEY' : 'OPENAI_API_KEY';
}

export async function suiteFingerprint() {
  return digest({ files: await filesIn(ROOT, ['node_modules', '.eve', '.vercel', '.output', 'dist', 'artifacts', 'output', '.cache', 'evidence']),
    dependencyLock: await readFile(join(ROOT, '../../package-lock.json'), 'utf8'),
    preparationPrompt: await readFile(join(ROOT, '../../src/platform/service-agent.ts'), 'utf8') });
}
async function taskPrompt(task) {
  const { workspacePreparationPrompt } = await import('../../src/platform/service-agent.ts');
  return workspacePreparationPrompt(await readFile(join(task.directory, 'public/task.md'), 'utf8'));
}
async function plannedTasks(tasks) {
  return Promise.all(tasks.map(async task => ({ ...task, promptHash: digest(await taskPrompt(task)) })));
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
  const result = { outcomes: failureOutcomes(task, 'infrastructure_error'), executed: false, cleanup: 'not_created', durationMs: 0 };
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
      else if (run.exitCode === 0) { result.outcomes = validateOutcomes(task, (await jsonFrom(root, '/root/verifier/result.json')).outcomes); result.executed = true; }
      else result.errorCode = 'verifier_process_failed';
    } catch { result.errorCode = 'verifier_transport_failed'; }
  } catch { result.errorCode = 'grading_infrastructure_failed'; }
  finally { result.cleanup = await stop(sandbox); result.durationMs = Date.now() - started; }
  return result;
}

// Generated commands use only this unprivileged identity. Halt writers before
// exporting either a completed candidate or a deadline checkpoint.
const freezeProgram = `
const fs = require('node:fs');
fs.chownSync('/candidate', 0, 0); fs.chmodSync('/candidate', 0o500);
function pids() { return fs.readdirSync('/proc').filter(p => /^\\d+$/.test(p)).filter(p => {
  try { const s = fs.readFileSync('/proc/' + p + '/status', 'utf8');
    return /^Uid:\\s+65534\\s/m.test(s) && !/^State:\\s+Z/m.test(s); } catch { return false; }
}).map(Number); }
for (let pass = 0; pass < 10; pass++) {
  const found = pids(); if (!found.length) break;
  for (const pid of found) { try { process.kill(pid, 'SIGSTOP'); } catch {} }
  for (const pid of found) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
if (pids().length) process.exit(1);
function seal(path) {
  const stat = fs.lstatSync(path); if (stat.isSymbolicLink()) throw Error('candidate symlink');
  fs.chownSync(path, 0, 0); fs.chmodSync(path, stat.isDirectory() ? 0o500 : 0o400);
  if (stat.isDirectory()) for (const name of fs.readdirSync(path)) seal(path + '/' + name);
}
seal('/candidate');
`;

export async function prepareControlledRun(task, model, directory, settings) {
  const { prepareControlled } = await import('./runtime/controlled.mjs');
  let sandbox; const started = Date.now();
  const result = { state: 'failed', errorCode: 'preparation_infrastructure_failed', model, adapter: 'controlled',
    arm: settings.arm, cleanup: 'not_created', durationMs: 0, usage: null };
  try {
    const prompt = await taskPrompt(task), publicFiles = await filesIn(join(task.directory, 'public'));
    result.promptHash = digest(prompt);
    sandbox = await Sandbox.create({ image: 'vercel/sandbox/node:24', resources: { vcpus: 2 }, persistent: false,
      timeout: settings.prepareSeconds * 1000 + 120000, networkPolicy: 'deny-all', ...credentials(), signal: AbortSignal.timeout(60000) });
    const root = sandbox.asUser('root'), candidate = sandbox.asUser('nobody');
    await sandboxCommand(root, 'mkdir', ['-p', '/candidate'], '/');
    await upload(root, publicFiles, '/candidate');
    await sandboxCommand(root, 'chown', ['-R', '65534:65534', '/candidate'], '/');
    let freezePromise;
    const guest = {
      runCommand: params => { if (freezePromise) throw new Error('Candidate is frozen'); return candidate.runCommand(params); },
      writeFiles: (...args) => { if (freezePromise) throw new Error('Candidate is frozen'); return candidate.writeFiles(...args); },
      readFileToBuffer: (...args) => candidate.readFileToBuffer(...args),
      async freezeCandidate({ signal } = {}) {
        freezePromise ??= (async () => {
          const stopped = await root.runCommand({ cmd: 'node', args: ['-e', freezeProgram], cwd: '/', timeoutMs: 10000,
            signal: signal ?? AbortSignal.timeout(15000) });
          if (stopped.exitCode !== 0) throw new Error('Candidate freeze failed');
        })();
        return freezePromise;
      },
    };
    const evidence = await prepareControlled({ sandbox: guest, prompt, model, arm: settings.arm,
      reasoningEffort: settings.reasoningEffort, timeoutMs: settings.prepareSeconds * 1000,
      maxOutputTokens: settings.maxOutputTokens, maxModelCalls: settings.maxModelCalls, initialFiles: publicFiles });
    const { bundle, events, durationMs, ...metadata } = evidence;
    Object.assign(result, metadata, { agentDurationMs: durationMs, errorCode: evidence.errorCode ?? null });
    await writeFile(join(directory, 'events.json'), JSON.stringify(events ?? [], null, 2), { mode: 0o600 });
    result.eventsFile = 'events.json';
    await guest.freezeCandidate();
    try {
      if (bundle) result.bundle = validateBundle(bundle);
      else if (settings.arm === 'agent') {
        await upload(root, [{ path: 'export.mjs', content: await readFile(join(ROOT, 'runtime/export.mjs'), 'utf8') }], '/root');
        await sandboxCommand(root, 'node', ['/root/export.mjs'], '/', 10000);
        result.bundle = validateBundle(await jsonFrom(root, '/tmp/candidate.json'));
      }
      if (result.bundle) { result.bundleHash = digest(result.bundle); result.artifactKind = result.state === 'completed' ? 'completed' : 'deadline-checkpoint'; }
      else if (result.state === 'completed') { result.state = 'failed'; result.errorCode = 'candidate_export_failed'; }
    } catch { result.artifactError = 'candidate_export_failed'; if (result.state === 'completed') { result.state = 'failed'; result.errorCode = 'candidate_export_failed'; } }
  } catch { result.state = 'failed'; result.errorCode = 'preparation_infrastructure_failed'; }
  finally { result.cleanup = await stop(sandbox); result.durationMs = Date.now() - started; }
  return result;
}

export async function prepare(task, adapter, model, outDirectory, settings = {}) {
  if (adapter === 'controlled') return prepareControlledRun(task, model, outDirectory, settings);
  const timeoutMs = task.limits.prepareSeconds * 1000;
  const publicFiles = await filesIn(join(task.directory, 'public'));
  const taskText = await readFile(join(task.directory, 'public/task.md'), 'utf8');
  const { workspacePreparationPrompt } = await import('../../src/platform/service-agent.ts');
  const prompt = workspacePreparationPrompt(taskText);
  const credential = preparationCredential(adapter, model);
  if (!process.env[credential]) throw new Error(`${credential} required`);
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
    if (adapter === 'eve') await sandboxCommand(sandbox.asUser('root'), 'chown', ['-R', '65534:65534', '/candidate'], '/');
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
      observedModels: evidence.observedModels ?? null, toolCalls: evidence.toolCalls ?? null, agentDurationMs: evidence.durationMs,
      ...(evidence.traceArtifacts ? { traceArtifacts: { ...evidence.traceArtifacts, directory: relative(outDirectory, evidence.traceArtifacts.directory) } } : {}) });
    if (adapter === 'eve') {
      const root = sandbox.asUser('root');
      await sandboxCommand(root, 'node', ['-e', freezeProgram], '/', 10000);
      // Failed preparations retain a frozen diagnostic checkpoint without
      // promoting its later fidelity result into primary completed-run success.
      try {
        await upload(root, [{ path: 'export.mjs', content: await readFile(join(ROOT, 'runtime/export.mjs'), 'utf8') }], '/root');
        await sandboxCommand(root, 'node', ['/root/export.mjs'], '/', 10000);
        result.bundle = validateBundle(await jsonFrom(root, '/tmp/candidate.json'));
        result.bundleHash = digest(result.bundle);
        result.artifactKind = result.state === 'completed' ? 'completed' : 'failed-preparation-checkpoint';
      } catch {
        result.artifactError = 'candidate_export_failed';
        if (result.state === 'completed') { result.state = 'failed'; result.errorCode = 'candidate_export_failed'; }
      }
    } else if (result.state === 'completed') {
      await sandbox.writeFiles([{ path: '/tmp/export.mjs', content: Buffer.from(await readFile(join(ROOT, 'runtime/export.mjs'), 'utf8')) }]);
      await sandboxCommand(sandbox, 'node', ['/tmp/export.mjs'], '/candidate', 10000);
      result.bundle = validateBundle(await jsonFrom(sandbox, '/tmp/candidate.json'));
      result.bundleHash = digest(result.bundle);
    }
  } catch { result.state = 'failed'; result.errorCode ??= 'candidate_export_failed'; }
  finally { result.cleanup = await stop(sandbox); result.durationMs = Date.now() - started; }
  return result;
}

export async function executeExperiment(plan, tasks, output, adapters = {}) {
  validatePlan(plan);
  const prepareCandidate = adapters.prepare ?? prepare;
  const gradeCandidate = adapters.grade ?? grade;
  const assertSources = adapters.assertSources ?? (async () => {
    if (await suiteFingerprint() !== plan.suiteHash) throw new Error('Sources changed during the experiment; retained partial evidence is ineligible');
  });
  const safeGrade = async (task, seed, bundle) => {
    try { return await gradeCandidate(task, seed, bundle); }
    catch { return { outcomes: failureOutcomes(task, 'infrastructure_error'), executed: false, cleanup: 'unconfirmed', errorCode: 'grading_infrastructure_failed' }; }
  };
  const report = { schemaVersion: 2, suiteVersion: PROTOCOL_VERSION, mode: 'experiment', planId: plan.id,
    suiteHash: plan.suiteHash, model: plan.model, reasoningEffort: plan.reasoningEffort, budget: plan.budget,
    tasks: plan.tasks, startedAt: new Date().toISOString(), preparations: [], rows: [] };
  const save = async () => {
    report.summary = compareReports(plan, [report]);
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  };
  await save();
  for (const job of plan.jobs) {
    await assertSources();
    const task = tasks.find(task => task.id === job.task);
    const relative = `${job.task}-${job.attempt}-${job.arm}`;
    const directory = join(output, relative); await mkdir(directory);
    let prepared;
    try {
      prepared = await prepareCandidate(task, 'controlled', plan.model, directory,
        { ...plan.budget, arm: job.arm, reasoningEffort: plan.reasoningEffort });
      if (prepared.bundle) { validateBundle(prepared.bundle); if (digest(prepared.bundle) !== prepared.bundleHash) throw new Error('Invalid frozen bundle'); }
      else if (prepared.state === 'completed') throw new Error('Completed preparation omitted candidate');
    } catch {
      prepared = { state: 'failed', errorCode: 'preparation_infrastructure_failed', cleanup: 'not_created' };
    }
    const { bundle, ...metadata } = prepared;
    report.preparations.push({ ...metadata, ...job, evidenceDirectory: relative });
    if (bundle) await writeFile(join(directory, 'candidate.json'), JSON.stringify(bundle), { mode: 0o600 });
    await save();
    await assertSources();
    for (const seed of plan.seeds) {
      await assertSources();
      let evidence;
      if (prepared.state === 'completed') {
        evidence = { ...await safeGrade(task, seed, bundle), candidateHash: prepared.bundleHash };
      } else {
        evidence = { outcomes: failureOutcomes(task, preparationStatus(prepared.errorCode)), executed: false };
        if (bundle) {
          // Diagnostic fidelity cannot turn an over-budget preparation into a pass.
          evidence.checkpoint = { ...await safeGrade(task, seed, bundle), candidateHash: prepared.bundleHash };
        }
      }
      report.rows.push({ ...job, seed, ...evidence });
      await save();
      await assertSources();
      console.log(`${job.task} ${job.arm} attempt ${job.attempt} seed ${seed}: ${evidence.outcomes.filter(o => o.status === 'passed').length}/${task.scenarios.length}${evidence.executed ? '' : ' (preparation failed; primary assertions not executed)'}`);
    }
  }
  report.finishedAt = new Date().toISOString(); await save();
  return report;
}

export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (['experiment', 'compare'].includes(options.command)) {
    const plan = validatePlan(JSON.parse(await readFile(resolve(options.plan), 'utf8')));
    const output = resolve(options.out); await mkdir(output, { recursive: false, mode: 0o700 });
    if (options.command === 'compare') {
      const reports = await Promise.all(options.reports.split(',').map(path => readFile(resolve(path), 'utf8').then(JSON.parse)));
      const summary = compareReports(plan, reports);
      await writeFile(join(output, 'comparison.json'), JSON.stringify(summary, null, 2));
      console.log(JSON.stringify(summary, null, 2));
      if (!summary.comparisonEligible) process.exitCode = 1;
      return;
    }
    const tasks = await plannedTasks(await loadTasks(plan.tasks.map(task => task.id)));
    if (await suiteFingerprint() !== plan.suiteHash || JSON.stringify(tasks.map(({ id, hash, promptHash, scenarios }) => ({ id, hash, promptHash, scenarios }))) !== JSON.stringify(plan.tasks)) throw new Error('Sources changed after planning; calibrate and create a fresh plan');
    await writeFile(join(output, 'plan.json'), JSON.stringify(plan, null, 2));
    const report = await executeExperiment(plan, tasks, output);
    console.log(JSON.stringify(report.summary, null, 2));
    if (report.summary.arms.some(arm => arm.strictAllSeedSuccessRate !== 1) || report.summary.ineligibilityReasons.some(reason => reason !== 'pilot_only')) process.exitCode = 1;
    return;
  }
  const tasks = await loadTasks(options.taskIds);
  if (options.command === 'list') { console.log(JSON.stringify(tasks.map(({ id, title, scenarios, reference }) => ({ id, title, scenarios: scenarios.length, reference })), null, 2)); return; }
  if (!tasks.length) throw new Error('No tasks');
  if (options.command === 'plan') {
    const suiteHash = await suiteFingerprint();
    const calibration = options.calibration ? validateCalibration(JSON.parse(await readFile(resolve(options.calibration), 'utf8')),
      tasks, options.seeds, suiteHash, Object.fromEntries(tasks.map(task => [task.id, mutationsFor(task.id)]))) : null;
    const plan = createPlan({ tasks: await plannedTasks(tasks), suiteHash, model: options.model, calibration,
      reasoningEffort: options['reasoning-effort'], seeds: options.seeds, attempts: options.attempts,
      prepareSeconds: Number(options['prepare-seconds'] ?? 240), maxOutputTokens: Number(options['max-output-tokens'] ?? 32000),
      maxModelCalls: Number(options['max-model-calls'] ?? 80), purpose: options.purpose ?? 'pilot' });
    const output = resolve(options.out); await mkdir(output, { recursive: false, mode: 0o700 });
    await writeFile(join(output, 'plan.json'), JSON.stringify(plan, null, 2));
    console.log(JSON.stringify({ planId: plan.id, preparations: plan.jobs.length, gradingTrials: plan.jobs.length * plan.seeds.length,
      purpose: plan.purpose, path: join(output, 'plan.json') }, null, 2));
    return;
  }
  if (options.command === 'grade' && tasks.length !== 1) throw new Error('grade requires exactly one --tasks ID');
  const references = ['oracle', 'calibrate'].includes(options.command) ? await referenceEvidence(tasks, options) : [];
  // Freeze imported artifacts once, so every seed observes the same candidate.
  const importedBundle = options.command === 'grade' ? validateBundle(await filesIn(resolve(options.candidate))) : null;
  const output = resolve(options.out);
  await mkdir(output, { recursive: false, mode: 0o700 });
  const report = { schemaVersion: 2, suiteVersion: PROTOCOL_VERSION, startedAt: new Date().toISOString(), mode: options.command,
    adapter: options.adapter ?? null, model: options.model ?? null, seeds: options.seeds, attempts: options.attempts,
    tasks: tasks.map(({ directory, ...t }) => t), references,
    suiteHash: await suiteFingerprint(),
    runtime: { image: 'vercel/sandbox/node:24', vcpus: 2, candidate: 'Node.js standard library',
      modelSeconds: options.adapter === 'controlled' ? Number(options['prepare-seconds'] ?? 240) : 240,
      modelTokenCapEqual: options.adapter === 'controlled', reasoningEffort: options['reasoning-effort'] ?? 'adapter-default (not normalized)',
      ...(options.adapter === 'controlled' ? { arm: options.arm, maxOutputTokens: Number(options['max-output-tokens'] ?? 32000), maxModelCalls: Number(options['max-model-calls'] ?? 80), serviceTier: 'default' } : {}) },
    ...(importedBundle ? { candidateHash: digest(importedBundle), candidateFile: 'candidate.json' } : {}),
    preparations: [], rows: [] };
  if (importedBundle) await writeFile(join(output, 'candidate.json'), JSON.stringify(importedBundle));
  const save = async () => { report.summary = summarize(report.rows, { taskIds: tasks.map(t => t.id), seeds: options.seeds, attempts: options.attempts, finalized: Boolean(report.finishedAt) }); await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2)); };
  await save();
  for (const task of tasks) for (let attempt = 1; attempt <= options.attempts; attempt++) {
    let prepared;
    if (options.command === 'run') {
      const directory = join(output, `${task.id}-${attempt}`); await mkdir(directory);
      prepared = await prepare(task, options.adapter, options.model, directory, { arm: options.arm,
        reasoningEffort: options['reasoning-effort'], prepareSeconds: Number(options['prepare-seconds'] ?? 240),
        maxOutputTokens: Number(options['max-output-tokens'] ?? 32000), maxModelCalls: Number(options['max-model-calls'] ?? 80) });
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
            const mutations = mutationsFor(task.id); if (!mutations?.length) throw new Error('Missing task mutations');
            evidence.mutations = [];
            for (const mutation of mutations) {
              const faulty = await oracle(task, seed, options, mutation);
              evidence.mutations.push({ id: mutation, hits: faulty.mutationHits, killed: faulty.mutationHits > 0 && faulty.outcomes.some(o => o.status !== 'passed'), outcomes: faulty.outcomes });
            }
          }
        }
        catch { evidence = { outcomes: failureOutcomes(task, 'infrastructure_error'), errorCode: 'oracle_execution_failed' }; }
      } else if (options.command === 'run' && prepared.state !== 'completed') {
        evidence = { outcomes: failureOutcomes(task, preparationStatus(prepared.errorCode)), executed: false };
        if (prepared.bundle) evidence.checkpoint = await grade(task, seed, prepared.bundle);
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
  if (options.command === 'calibrate') {
    report.controls = { positiveWorkflowChecks: report.rows.reduce((n, row) => n + row.outcomes.length, 0),
      distinctMutations: new Set(report.rows.flatMap(row => row.mutations?.map(mutation => mutation.id) ?? [])).size,
      mutationRuns: report.rows.reduce((n, row) => n + (row.mutations?.length ?? 0), 0),
      detectedMutationRuns: report.rows.reduce((n, row) => n + (row.mutations?.filter(mutation => mutation.killed).length ?? 0), 0) };
    await save();
  }
  if (report.summary.strictMacroSuccessRate !== 1 || (options.command === 'calibrate' && report.rows.some(row => !row.mutations?.length || row.mutations.some(mutation => !mutation.killed)))) process.exitCode = 1;
}
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
