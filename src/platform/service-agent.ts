import { Codex, type CodexOptions, type ThreadOptions, type TurnOptions } from '@openai/codex-sdk';
import { mkdtemp, rm, readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { serviceProcessEnvironment, type WorkspaceAgent } from './service-workspaces.js';

type AgentClient = { startThread(options: ThreadOptions): { run(prompt: string, options: TurnOptions): Promise<{ finalResponse: string }> } };
type AgentFactory = (options: CodexOptions) => AgentClient;
export interface CodexWorkspaceAgentOptions { model?: string; env?: Record<string, string>; config?: CodexOptions['config']; apiKey?: string; useCliAuth?: boolean; sandboxMode?: ThreadOptions['sandboxMode'] }

export function workspacePreparationPrompt(instructions: string) {
  return `Prepare the software services and end-to-end workflow described below in this working directory. Read the supplied documentation, instructions, source code, schemas, fixtures, and binary files as needed using your coding tools. Implement or adapt the service components with ordinary executable code.

Preserve the specified native interfaces and payloads: HTTP methods, routes, query strings, headers, RPC formats, CBOR, text, and binary data must work directly with the client's existing protocol. Do not require the user to convert traffic to JSON or author input/output schemas. Use existing code and dependencies where useful. When details are missing, choose a simple reasonable implementation and record your assumptions.

Create run.sh as a reproducible entry point, or preserve the supplied launch command. If tests are requested, run.sh should start the required services, run the actual clients/tests, propagate their exit status, and stop child processes. If a long-running service is requested, run.sh should keep it in the foreground, bind to loopback by default, and print its address. Keep service processes in the launch process group; do not daemonize. Use ephemeral ports where practical. Files and state in this directory persist between runs.

You may edit files, execute commands, and install necessary dependencies. Install dependencies inside this workspace (for example node_modules or .venv), and record their installation in the reproducible entry point or setup instructions. Do not rely on pip --user, global installs, or preparation HOME: preparation has a temporary home that will be removed before Run. The execution host controls isolation and available tooling. Write only within the supplied workspace; you may also read explicitly supplied external context paths. Do not access unrelated host files, credentials, or services. Do not leave servers running after preparation. Verify what you can during preparation, then explain the generated entry point, assumptions, and verification results in ordinary text. Never claim a test passed unless you ran it successfully.

USER INSTRUCTIONS:\n${instructions}`;
}

/** A coding agent with real files and tools, without a response schema or JSON payload contract. */
export class CodexWorkspaceAgent implements WorkspaceAgent {
  constructor(private readonly options: CodexWorkspaceAgentOptions = {}, private readonly factory: AgentFactory = options => new Codex(options)) {}
  async prepare(directory: string, instructions: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    // Keep user configuration, integrations, and project discovery out of this
    // agent. CLI authentication copies only the login file into a fresh home.
    const temporaryHome = await mkdtemp(join(tmpdir(), 'xentropy-agent-'));
    let sourceAuth: { path: string; bytes: Buffer } | undefined;
    let retainAuth = false;
    try {
      const useCliAuth = this.options.useCliAuth ?? (!this.options.apiKey && !this.options.config?.model_provider);
      if (useCliAuth) {
        const source = join(this.options.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'auth.json');
        try {
          const bytes = await readFile(source);
          await writeFile(join(temporaryHome, 'auth.json'), bytes, { mode: 0o600 });
          sourceAuth = { path: source, bytes };
        }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      const userHome = join(temporaryHome, 'home');
      await mkdir(userHome, { mode: 0o700 });
      const env = { ...serviceProcessEnvironment(), ...(this.options.env ?? {}), HOME: userHome, USERPROFILE: userHome, CODEX_HOME: temporaryHome };
      const client = this.factory({ apiKey: this.options.apiKey, env,
        config: { ...(this.options.config ?? {}), project_doc_max_bytes: 0, web_search: 'disabled',
          features: { shell_tool: true, apply_patch_freeform: true, apps: false, plugins: false, hooks: false, memories: false, skill_search: false, skip_host_skill_discovery: true } } });
      const thread = client.startThread({ model: this.options.model, workingDirectory: directory, skipGitRepoCheck: true,
        sandboxMode: this.options.sandboxMode ?? 'workspace-write', networkAccessEnabled: true, approvalPolicy: 'never', webSearchMode: 'disabled' });
      const turn = await thread.run(workspacePreparationPrompt(instructions), { signal });
      return turn.finalResponse;
    } finally {
      try {
        if (sourceAuth) {
          const refreshed = await readFile(join(temporaryHome, 'auth.json'));
          if (!refreshed.equals(sourceAuth.bytes)) {
            const current = await readFile(sourceAuth.path).catch(error => {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
              throw error;
            });
            // Respect a concurrent login/logout. Only refresh the unchanged login
            // that this agent originally used, and only copy authentication back.
            if (current?.equals(sourceAuth.bytes)) {
              const temporary = `${sourceAuth.path}.xentropy-${randomUUID()}.tmp`;
              try {
                await writeFile(temporary, refreshed, { mode: 0o600, flag: 'wx' });
                const latest = await readFile(sourceAuth.path).catch(error => {
                  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
                  throw error;
                });
                if (latest?.equals(sourceAuth.bytes)) await rename(temporary, sourceAuth.path);
              } finally { await rm(temporary, { force: true }); }
            }
          }
        }
      } catch {
        retainAuth = true;
        throw new Error('Could not preserve the refreshed Codex login. Reconnect Codex before preparing another workspace.');
      } finally {
        // Preserve the private credential copy on persistence failure; never put
        // its contents or location into run output.
        if (!retainAuth) await rm(temporaryHome, { recursive: true, force: true });
      }
    }
  }
}
