import { Writable } from 'node:stream';

export const FINALIZATION_RESERVE_MS = 45_000;
export const SHELL_COMMAND_BUDGET_MS = 20_000;

// Wait for stream closure, not merely shell exit: descendants can inherit pipes.
// Stay alive on SIGTERM so GNU timeout can SIGKILL the entire group if needed.
const supervisor = `const {spawn}=require('node:child_process');
process.on('SIGTERM',()=>{});
const child=spawn('sh',['-lc',process.argv[1]],{stdio:['ignore','pipe','pipe']});
child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);
child.on('error',()=>process.exit(127));
child.on('close',code=>process.exit(Number.isInteger(code)?code:1));`;

export function shellBudget({ env = process.env, now = Date.now, reserveMs = FINALIZATION_RESERVE_MS, commandBudgetMs = SHELL_COMMAND_BUDGET_MS } = {}) {
  const remainingMs = Math.max(0, Math.floor(Number(env.FIDELITY_EVE_DEADLINE) - now()));
  const availableMs = remainingMs - reserveMs;
  return { remainingMs, commandBudgetMs: Math.max(0, Math.min(commandBudgetMs, availableMs)), phase: availableMs > 0 ? 'work' : 'finalize' };
}

function boundedOutput(limit = 12_000) {
  let text = '';
  let truncated = false;
  return { stream: new Writable({ write(chunk, _encoding, done) {
    text += chunk.toString();
    if (text.length > limit) { text = text.slice(-limit); truncated = true; }
    done();
  } }), value: () => ({ text, truncated }) };
}

// A separate host timer bounds the entire connection and streamed command,
// including SDK calls that ignore AbortSignal or a missing stream terminator.
function boundedOperation(operation, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('command_timeout'));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(operation).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// Injectable timings/SDK connector are host-side offline test controls only.
export async function executeShell(command, { env = process.env, connect, now = Date.now, monotonicNow = () => performance.now(), reserveMs = FINALIZATION_RESERVE_MS, commandBudgetMs = SHELL_COMMAND_BUDGET_MS } = {}) {
  const budget = shellBudget({ env, now, reserveMs, commandBudgetMs });
  const deadline = Number(env.FIDELITY_EVE_DEADLINE);
  const metadata = () => ({ timeRemainingMs: Math.max(0, Math.floor(deadline - now())), finalizationReserveMs: reserveMs, commandBudgetMs: budget.commandBudgetMs });
  if (!Number.isFinite(deadline) || now() >= deadline) return { stdout: '', stderr: '', exitCode: null, errorCode: 'timeout', ...metadata() };
  if (budget.phase === 'finalize') return { stdout: '', stderr: '', exitCode: null, errorCode: 'finalization_required', ...metadata() };
  if (!env.FIDELITY_EVE_SANDBOX_NAME) return { stdout: '', stderr: '', exitCode: null, errorCode: 'missing_sandbox', ...metadata() };
  const credentials = env.VERCEL_TOKEN ? { token: env.VERCEL_TOKEN, teamId: env.VERCEL_TEAM_ID, projectId: env.VERCEL_PROJECT_ID } : {};
  const stdout = boundedOutput();
  const stderr = boundedOutput();
  const startedAt = monotonicNow();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, budget.commandBudgetMs));
  const signal = AbortSignal.any([AbortSignal.timeout(Math.max(1, Math.floor(deadline - now()))), controller.signal]);
  try {
    const result = await boundedOperation(async () => {
      const get = connect ?? (async options => { const { Sandbox } = await import('@vercel/sandbox'); return Sandbox.get(options); });
      const sandbox = await get({ name: env.FIDELITY_EVE_SANDBOX_NAME, ...credentials, signal });
      signal.throwIfAborted();
      const elapsedMs = Math.max(0, monotonicNow() - startedAt);
      const remainingHostMs = Math.max(0, Math.floor(budget.commandBudgetMs - elapsedMs));
      const currentBudget = shellBudget({ env, now, reserveMs, commandBudgetMs: remainingHostMs });
      if (currentBudget.commandBudgetMs <= 0) throw new Error('command_timeout');
      // GNU timeout owns a process group and terminates descendants that keep
      // output pipes open. Leave two seconds for SIGKILL after SIGTERM.
      const runMs = Math.max(1, currentBudget.commandBudgetMs - 3_000);
      return sandbox.asUser('nobody').runCommand({
        cmd: 'timeout', args: ['--signal=TERM', '--kill-after=2s', `${runMs / 1000}s`, 'node', '-e', supervisor, command], cwd: '/candidate',
        // Never forward process.env: credentials remain in the control plane.
        timeoutMs: Math.max(1, Math.floor(currentBudget.commandBudgetMs)), signal,
        stdout: stdout.stream, stderr: stderr.stream,
      });
    }, signal);
    const exitCode = Number.isInteger(result.exitCode) ? result.exitCode : null;
    return { stdout: stdout.value().text, stderr: stderr.value().text, exitCode,
      truncated: stdout.value().truncated || stderr.value().truncated,
      ...([124, 137].includes(exitCode) ? { errorCode: 'command_timeout' } : {}), ...metadata() };
  } catch {
    return { stdout: stdout.value().text, stderr: stderr.value().text, exitCode: null,
      truncated: stdout.value().truncated || stderr.value().truncated,
      errorCode: now() >= deadline ? 'timeout' : signal.aborted ? 'command_timeout' : 'shell_execution_failed', ...metadata() };
  } finally { clearTimeout(timer); }
}
