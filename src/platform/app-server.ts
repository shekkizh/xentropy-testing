import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simulationPrompt, SimulationError, type Simulator, type ComponentResponse } from '@xentropy/core';
import type { LoadedComponent } from '@xentropy/core';
import { AuthError, type AuthManager } from './auth.js';
import { APP_SERVER_SANDBOX, SANDBOX_POLICY, simulationConfigArguments } from '@xentropy/core/sandbox';
const codexCli = createRequire(import.meta.url).resolve('@openai/codex/bin/codex.js');
// Each request gets its own process, workspace and user token. No shared Codex login.
export class PlanSimulator implements Simulator {
  constructor(private readonly auth: AuthManager, private readonly account: string, private readonly model: string) {}
  async simulate(component: LoadedComponent, input: unknown, signal: AbortSignal, scenario?: string): Promise<ComponentResponse> {
    let token: string;
    try { token = await this.auth.token(this.account); }
    catch (error) { throw new SimulationError(error instanceof AuthError ? error.message : 'Could not authorize this ChatGPT plan request.'); }
    signal.throwIfAborted();
    const directory = await mkdtemp(join(tmpdir(), 'xentropy-run-'));
    const config = [
      'model_provider="openai_chatgpt_plan"', 'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
      'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
      'model_providers.openai_chatgpt_plan.env_key="XENTROPY_ACCESS_TOKEN"',
      'model_providers.openai_chatgpt_plan.wire_api="responses"',
      'model_providers.openai_chatgpt_plan.requires_openai_auth=false',
      'model_providers.openai_chatgpt_plan.supports_websockets=false'
    ];
    const child = spawn(process.execPath, [codexCli, 'app-server', '--listen', 'stdio://', ...config.flatMap(c => ['-c', c]), ...simulationConfigArguments()], {
      cwd: directory, env: { ...process.env, XENTROPY_ACCESS_TOKEN: token, CODEX_HOME: join(directory, 'codex') }, stdio: ['pipe', 'pipe', 'pipe']
    });
    // Stderr can contain prompts or provider details. Do not expose it to the UI.
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    let sequence = 0;
    let stopped = false;
    const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
    let complete!: (value: ComponentResponse) => void;
    let fail!: (error: Error) => void;
    let threadId: string | undefined;
    let usage: unknown;
    let finalText = '';
    const completion = new Promise<ComponentResponse>((resolve, reject) => { complete = resolve; fail = reject; });
    // Keep early process errors handled while initialize/thread/start is pending.
    void completion.catch(() => {});
    const stop = (error: Error) => {
      if (stopped) return; stopped = true;
      for (const request of pending.values()) request.reject(error);
      pending.clear(); fail(error);
    };
    const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
    const request = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
      if (stopped) return reject(new SimulationError('Codex process stopped.'));
      const id = ++sequence; pending.set(id, { resolve, reject }); send({ id, method, params });
    });
    child.on('error', () => stop(new SimulationError('Could not start Codex.')));
    child.on('exit', () => stop(new SimulationError('Codex exited before completing the turn.')));
    child.stdin.on('error', () => stop(new SimulationError('Codex connection closed.')));
    const abort = () => { stop(new SimulationError('Codex run cancelled or timed out.')); child.kill(); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    lines.on('line', line => {
      try {
        const message = JSON.parse(line);
        if (message.method && message.id !== undefined) {
          // No tools or host interaction are permitted by this simulator.
          send({ id: message.id, error: { code: -32601, message: 'Interactive tools are disabled for simulation.' } }); return;
        }
        if (message.id !== undefined) {
          const p = pending.get(message.id); pending.delete(message.id);
          if (message.error) p?.reject(new SimulationError('Codex rejected the request. Check the model and plan permissions.'));
          else p?.resolve(message.result);
        } else if (message.method === 'item/completed' && message.params.item.type === 'agentMessage') {
          finalText = message.params.item.text;
        } else if (message.method === 'thread/tokenUsage/updated') usage = message.params.tokenUsage;
        else if (message.method === 'turn/completed') {
          if (message.params.turn.status !== 'completed') return stop(new SimulationError('Codex turn failed or was interrupted. Check plan usage and model access.'));
          const item = message.params.turn.items?.findLast((i: any) => i.type === 'agentMessage');
          const response = JSON.parse(item?.text ?? finalText) as ComponentResponse;
          complete({ ...response, execution: { threadId, model: this.model, usage, sandbox: SANDBOX_POLICY } });
        }
      } catch { stop(new SimulationError('Codex returned an invalid protocol message or response.')); }
    });
    try {
      await request('initialize', { clientInfo: { name: 'Xentropy', title: 'Xentropy', version: '0.2.0' }, capabilities: { experimentalApi: false } });
      send({ method: 'initialized' });
      const thread = await request('thread/start', { model: this.model, modelProvider: 'openai_chatgpt_plan', cwd: directory,
        sandbox: SANDBOX_POLICY.sandboxMode, approvalPolicy: SANDBOX_POLICY.approvalPolicy, ephemeral: true });
      threadId = thread.thread.id;
      const { prompt, outputSchema } = simulationPrompt(component, input, scenario);
      await request('turn/start', { threadId, input: [{ type: 'text', text: prompt }], outputSchema, sandboxPolicy: APP_SERVER_SANDBOX });
      return await completion;
    } finally {
      signal.removeEventListener('abort', abort); stopped = true; lines.close();
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 2000); force.unref();
      if (child.exitCode === null && child.signalCode === null) await new Promise<void>(resolve => child.once('exit', () => resolve()));
      clearTimeout(force);
      await rm(directory, { recursive: true, force: true });
    }
  }
}
