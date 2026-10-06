// Trusted verifier process. Only public/task.md and candidate files reach preparation.
import { readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const [requestPath, resultPath] = process.argv.slice(2);
const request = JSON.parse(await readFile(requestPath, 'utf8'));
const { scenarios } = await import(request.verifier);
let child, proxy;
const results = [];
function kill() { if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } }
process.on('exit', kill);
const watchdog = setTimeout(() => { kill(); process.exit(124); }, request.timeoutMs);
try {
  if (request.command) {
    child = spawn(request.command[0], request.command.slice(1), {
      cwd: request.cwd, detached: true, stdio: 'ignore',
      env: { PATH: process.env.PATH, HOME: request.cwd, PORT: String(request.port), LANG: 'C.UTF-8' },
      ...(request.sealed ? { uid: 65534, gid: 65534 } : {})
    });
    let spawnError;
    child.on('error', error => { spawnError = error; });
    const readyBy = Date.now() + 5000;
    for (;;) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw new Error('Server exited before readiness');
      const ready = await new Promise(resolve => {
        const socket = createConnection({ host: '127.0.0.1', port: request.port });
        socket.setTimeout(100);
        const done = ok => { socket.destroy(); resolve(ok); };
        socket.once('connect', () => done(true)); socket.once('error', () => done(false)); socket.once('timeout', () => done(false));
      });
      if (ready) break;
      if (Date.now() > readyBy) throw new Error('Server readiness deadline exceeded');
      await delay(25);
    }
  }
  if (request.mutation) {
    const { startFaultProxy } = await import('./faults.mjs');
    proxy = await startFaultProxy({ port: request.port, mutation: request.mutation });
  }
  for (const scenario of scenarios) {
    const started = Date.now();
    try {
      // Clients must set their own bounded IO deadlines and close in finally.
      await scenario.run({ host: '127.0.0.1', port: proxy?.port ?? request.port, seed: request.seed });
      results.push({ id: scenario.id, category: scenario.category, status: 'passed', durationMs: Date.now() - started });
    } catch (error) {
      results.push({ id: scenario.id, category: scenario.category, status: 'failed', durationMs: Date.now() - started, error: String(error.message).slice(0, 2000) });
    }
  }
} catch (error) {
  for (const scenario of scenarios) results.push({ id: scenario.id, category: scenario.category, status: 'failed', durationMs: 0, error: String(error.message).slice(0, 2000) });
} finally {
  kill(); clearTimeout(watchdog);
  if (proxy) await proxy.close();
  await writeFile(resultPath, JSON.stringify({ outcomes: results, mutationHits: proxy?.hits ?? null }));
}
