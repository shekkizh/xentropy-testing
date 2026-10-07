import { Writable } from 'node:stream';

function boundedOutput(limit = 12_000) {
  let text = '';
  let truncated = false;
  return {
    stream: new Writable({ write(chunk, _encoding, done) {
      text += chunk.toString();
      if (text.length > limit) { text = text.slice(-limit); truncated = true; }
      done();
    } }),
    value: () => ({ text, truncated }),
  };
}

// Injectable SDK connector is used by offline tests only. The authored tool passes
// just the command; candidates cannot change this host-side implementation.
export async function executeShell(command, { env = process.env, connect, now = Date.now } = {}) {
  const remaining = Number(env.FIDELITY_EVE_DEADLINE) - now();
  if (!Number.isFinite(remaining) || remaining <= 0) {
    return { stdout: '', stderr: '', exitCode: null, errorCode: 'timeout' };
  }
  if (!env.FIDELITY_EVE_SANDBOX_NAME) {
    return { stdout: '', stderr: '', exitCode: null, errorCode: 'missing_sandbox' };
  }
  const credentials = env.VERCEL_TOKEN
    ? { token: env.VERCEL_TOKEN, teamId: env.VERCEL_TEAM_ID, projectId: env.VERCEL_PROJECT_ID }
    : {};
  const stdout = boundedOutput();
  const stderr = boundedOutput();
  const signal = AbortSignal.timeout(Math.max(1, Math.floor(remaining)));
  try {
    const get = connect ?? (async options => {
      const { Sandbox } = await import('@vercel/sandbox');
      return Sandbox.get(options);
    });
    const sandbox = await get({ name: env.FIDELITY_EVE_SANDBOX_NAME, ...credentials, signal });
    const commandRemaining = Number(env.FIDELITY_EVE_DEADLINE) - now();
    if (commandRemaining <= 0) throw new Error('timeout');
    const result = await sandbox.asUser('nobody').runCommand({
      cmd: 'sh', args: ['-lc', command], cwd: '/candidate',
      // Never copy process.env: the guest must not receive model or Vercel credentials.
      timeoutMs: Math.max(1, Math.min(60_000, Math.floor(commandRemaining))), signal,
      stdout: stdout.stream, stderr: stderr.stream,
    });
    return {
      stdout: stdout.value().text, stderr: stderr.value().text,
      exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
      truncated: stdout.value().truncated || stderr.value().truncated,
    };
  } catch {
    // SDK exceptions can include HTTP request headers; expose only a fixed category.
    return {
      stdout: stdout.value().text, stderr: stderr.value().text, exitCode: null,
      truncated: stdout.value().truncated || stderr.value().truncated,
      errorCode: signal.aborted || now() >= Number(env.FIDELITY_EVE_DEADLINE) ? 'timeout' : 'shell_execution_failed',
    };
  }
}
