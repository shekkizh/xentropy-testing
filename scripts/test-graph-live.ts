import { mkdir, writeFile } from 'node:fs/promises';
import { GraphClient } from '../src/graph/client.js';
import { runWorkflow } from '../src/graph/runner.js';
import { assertWorkflow, selectedNodes } from '../src/graph/model.js';
// This test contacts the configured deployed API and its real Eve provider.
// Save the fixture through the signed-in UI before creating its scoped token.
const report: Record<string, unknown> = {
    passed: false,
    modelInference: true,
    startedAt: new Date().toISOString(),
    runs: [],
};
let stage = 'configuration';
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
try {
    const base = process.env.XENTROPY_API_URL;
    const token = process.env.XENTROPY_RUNNER_TOKEN;
    const workflowId = process.env.XENTROPY_LIVE_WORKFLOW_ID ?? 'live-smoke';
    if (!base || !token)
        throw new Error('Missing configuration');
    const client = new GraphClient(base, token);
    stage = 'load-saved-workflow';
    const workflow = await client.getWorkflow(workflowId);
    assertWorkflow(workflow);
    const test = workflow.tests[0];
    const selected = selectedNodes(workflow, test);
    const modes = workflow.nodes.filter(node => selected.has(node.id)).map(node => test.modes?.[node.id] ?? node.mode);
    if (!modes.includes('real') || !modes.includes('simulate'))
        throw new Error('Live case must execute both real and simulated nodes');
    const runIds = new Set<string>();
    for (let attempt = 1; attempt <= 2; attempt++) {
        stage = `start-fresh-session-${attempt}`;
        const run = await client.startRun(workflow, test.id, 'local');
        if (runIds.has(run.id))
            throw new Error('Session was reused');
        runIds.add(run.id);
        stage = `execute-session-${attempt}`;
        const result = await runWorkflow(client, run, {
            signal: controller.signal,
            pollIntervalMs: 1000,
            secrets: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [
                string,
                string
            ] => entry[1] !== undefined)),
        });
        // Evidence deliberately excludes inputs, outputs, files, endpoint URLs,
        // credentials and provider error text. Inspect those only when signed in.
        (report.runs as unknown[]).push({
            attempt,
            runId: result.id,
            status: result.status,
            creditsUsed: result.creditsUsed,
            nodes: Object.values(result.nodes).map(node => ({
                nodeId: node.nodeId,
                source: node.source,
                status: node.status,
                httpStatus: node.httpStatus,
                startedAt: node.startedAt,
                finishedAt: node.finishedAt,
            })),
        });
        if (result.status !== 'passed')
            throw new Error('Live run failed');
        if (!result.pricing?.model || !(Number(result.creditsUsed) > 0))
            throw new Error('Missing hosted simulation admission evidence');
        for (const node of workflow.nodes.filter(node => selected.has(node.id))) {
            if (result.nodes[node.id]?.status !== 'passed')
                throw new Error('Selected node did not pass');
        }
    }
    report.passed = true;
}
catch {
    report.failedStage = stage;
    report.error = 'Live verification did not pass. Inspect the authenticated run history and deployment logs.';
    process.exitCode = 1;
}
finally {
    report.finishedAt = new Date().toISOString();
    await mkdir('artifacts', {
        recursive: true
    });
    await writeFile('artifacts/graph-live.json', `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report));
}
