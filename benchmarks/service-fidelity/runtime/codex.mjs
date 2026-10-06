import { Codex } from '@openai/codex-sdk';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
const request = JSON.parse(await readFile('/agent/request.json', 'utf8'));
await mkdir('/tmp/codex-home', { recursive: true });
const started = Date.now();
const result = { state: 'failed', model: request.model, observedModels: null, usage: null, toolCalls: 0, durationMs: 0 };
try {
  const client = new Codex({ apiKey: 'sandbox-broker',
    env: { PATH: process.env.PATH, HOME: '/tmp/codex-home', CODEX_HOME: '/tmp/codex-home' },
    config: { project_doc_max_bytes: 0, web_search: 'disabled', features: { apps: false, plugins: false, hooks: false, memories: false, skill_search: false, skip_host_skill_discovery: true } } });
  const thread = client.startThread({ model: request.model, workingDirectory: '/candidate', skipGitRepoCheck: true,
    sandboxMode: 'danger-full-access', approvalPolicy: 'never', webSearchMode: 'disabled' });
  const { events } = await thread.runStreamed(request.prompt, { signal: AbortSignal.timeout(request.timeoutMs) });
  for await (const event of events) {
    // turn.completed is the terminal protocol event. Closing the iterator also
    // closes the CLI process; waiting for inherited stdout can otherwise stall.
    if (event.type === 'turn.completed') { result.usage = event.usage; result.state = 'completed'; break; }
    if (event.type === 'item.completed' && ['command_execution', 'mcp_tool_call'].includes(event.item.type)) result.toolCalls++;
    if (event.type === 'turn.failed') { result.errorCode = 'model_turn_failed'; break; }
  }
} catch { result.state = 'failed'; result.errorCode = Date.now() - started >= request.timeoutMs ? 'prepare_timeout' : 'model_turn_failed'; }
result.durationMs = Date.now() - started;
await writeFile('/agent/result.json', JSON.stringify(result));
