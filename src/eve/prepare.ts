import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_EVE_MODEL = 'zai/glm-5.3-flash';
export interface EvePreparationRequest { prompt: string; model: string; sandboxName: string; timeoutMs: number }
export interface EvePreparationResult {
  state: 'completed' | 'failed'; model: string | null; observedModels: string[];
  usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; costUsd?: number; partial?: true } | null;
  durationMs: number; toolCalls: number | null; summary: string | null; errorCode: string | null;
  /** Opaque evidence identifier safe to include in hosted operation metadata. */
  traceId?: string;
  traceArtifacts?: { directory: string; viewer?: string; events?: string; manifest: string };
}
export interface EvePreparationOptions {
  signal: AbortSignal;
  /** Trusted control-plane credentials; never forwarded to the supplied VM. */
  env?: Record<string, string>;
  /** Persistent evidence root. Each operation receives its own private directory. */
  traceDirectory?: string;
  adapterRoot?: string;
}

/** Run the same pinned Eve harness used by the service-fidelity benchmark.
 * Sandbox creation, /candidate staging, export, and cleanup belong to the caller. */
export async function prepareEveWorkspace(request: EvePreparationRequest, options: EvePreparationOptions): Promise<EvePreparationResult> {
  options.signal.throwIfAborted();
  const adapter = resolve(options.adapterRoot ?? fileURLToPath(new URL('../../benchmarks/service-fidelity/adapters/eve/', import.meta.url)));
  const evidenceRoot = resolve(options.traceDirectory ?? join(tmpdir(), 'xentropy-eve-evidence'));
  await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(evidenceRoot, 'prepare-'));
  const requestPath = join(directory, 'request.json');
  const resultPath = join(directory, 'result.json');
  await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
  try {
    // The adapter maintains its own strict allowlist. No credentials enter /candidate.
    const child = spawn(process.execPath, [join(adapter, 'run.mjs'), requestPath, resultPath], {
      cwd: dirname(adapter), env: { ...process.env, ...options.env }, stdio: 'ignore', detached: process.platform !== 'win32',
    });
    let force: NodeJS.Timeout | undefined;
    const stop = (signal: NodeJS.Signals) => {
      try { if (child.pid) process.platform === 'win32' ? child.kill(signal) : process.kill(-child.pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    };
    const abort = () => { stop('SIGTERM'); force ??= setTimeout(() => stop('SIGKILL'), 2000); force.unref(); };
    options.signal.addEventListener('abort', abort, { once: true });
    if (options.signal.aborted) abort();
    try {
      await new Promise<void>((complete, fail) => {
        child.once('error', () => fail(new Error('Could not start the Eve preparation adapter. Install its pinned dependencies.')));
        child.once('close', () => complete());
      });
    } finally {
      if (force) clearTimeout(force);
      options.signal.removeEventListener('abort', abort);
    }
    options.signal.throwIfAborted();
    const result = JSON.parse(await readFile(resultPath, 'utf8')) as EvePreparationResult;
    if (!['completed', 'failed'].includes(result.state) || !Array.isArray(result.observedModels)
        || typeof result.durationMs !== 'number' || !Number.isFinite(result.durationMs)) throw new Error('Eve returned an invalid preparation result.');
    return { ...result, traceId: basename(directory) };
  } finally {
    // The request can contain private workspace instructions. Retain only the
    // sanitized result and trace artifacts exported by the trusted adapter.
    await rm(requestPath, { force: true });
  }
}
