import { Codex } from '@openai/codex-sdk';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
// Optional trusted paths let offline protocol tests run this exact guest worker.
const [requestPath = '/agent/request.json', resultPath = '/agent/result.json', codexHome = '/tmp/codex-home'] = process.argv.slice(2);
const request = JSON.parse(await readFile(requestPath, 'utf8'));
await mkdir(codexHome, { recursive: true });
const started = Date.now();
const result = { state: 'failed', model: request.model, observedModels: null, usage: null, toolCalls: 0, durationMs: 0 };
try {
  const client = new Codex({ apiKey: 'sandbox-broker',
    env: { PATH: process.env.PATH, HOME: codexHome, CODEX_HOME: codexHome },
    config: { project_doc_max_bytes: 0, web_search: 'disabled', features: { apps: false, plugins: false, hooks: false, memories: false, skill_search: false, skip_host_skill_discovery: true } } });
  const thread = client.startThread({ model: request.model, workingDirectory: '/candidate', skipGitRepoCheck: true,
    sandboxMode: 'danger-full-access', approvalPolicy: 'never', webSearchMode: 'disabled' });
  const { events } = await thread.runStreamed(request.prompt, { signal: AbortSignal.timeout(request.timeoutMs) });
  for await (const event of events) {
    // Stop consuming once the terminal event arrives; background descendants
    // can keep the SDK's inherited stdout open after the model has finished.
    if (event.type === 'turn.completed') { result.usage = event.usage; result.state = 'completed'; break; }
    if (event.type === 'item.completed' && ['command_execution', 'mcp_tool_call'].includes(event.item.type)) result.toolCalls++;
    if (event.type === 'turn.failed') { result.errorCode = 'model_turn_failed'; break; }
  }
} catch { result.state = 'failed'; result.errorCode = Date.now() - started >= request.timeoutMs ? 'prepare_timeout' : 'model_turn_failed'; }
result.durationMs = Date.now() - started;
await writeFile(resultPath, JSON.stringify(result));
// SDK iterator cleanup kills the CLI, but descendants can retain its pipe
// handles and keep Node alive. The result file is fully written; the host owns
// candidate export and Sandbox cleanup. Failure is represented in result.state.
process.exit(0);
