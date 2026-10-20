import { readFile } from 'node:fs/promises';
import { GraphClient } from './client.js';
import { assertWorkflow } from './model.js';
import { runWorkflow } from './runner.js';
import { startDependencyBridge } from './dependency-bridge.js';
const args = process.argv.slice(2);
const help = 'Usage: npm run graph:run -- <workflow.json> [test-id]\n       npm run graph:run -- --resume <run-id>\nEnvironment: XENTROPY_API_URL, XENTROPY_RUNNER_TOKEN; real-service secretHeaders resolve environment variables.\nConfigure your real application with each dependency env=http://127.0.0.1:port before running. The runner starts its simulated dependency endpoints before executing the graph and closes them when the run ends.';
async function main(): Promise<void> {
    if (!args.length || args.includes('--help')) {
        console.log(help);
        return;
    }
    const base = process.env.XENTROPY_API_URL, token = process.env.XENTROPY_RUNNER_TOKEN;
    if (!base || !token)
        throw new Error('Set XENTROPY_API_URL and XENTROPY_RUNNER_TOKEN');
    const client = new GraphClient(base, token);
    const controller = new AbortController();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
    const options = {
        signal: controller.signal, secrets: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [
            string,
            string
        ] => entry[1] !== undefined)), onUpdate: (run: import('./model.js').Run) => {
            process.stderr.write(`\r${run.id}: ${Object.values(run.nodes).filter(n => n.status === 'passed').length}/${run.workflow.nodes.length} passed   `);
        },
        startDependencies: (run: import('./model.js').Run, signal: AbortSignal) => startDependencyBridge(client, run, {
            signal,
            secrets: [token, ...run.workflow.nodes.flatMap(node => Object.values(node.real?.secretHeaders ?? {}).map(ref => process.env[ref] ?? ''))],
            onReady: addresses => {
                process.stderr.write('\nSimulated dependency endpoints are ready. Your application must already use these base URLs:\n');
                for (const address of addresses) process.stderr.write(`export ${address.env}=${address.baseUrl}  # POST ${address.url}\n`);
            }
        })
    };
    if (args[0] === '--resume') {
        if (!args[1])
            throw new Error(help);
        const run = await client.getRun(args[1]);
        if (run.location !== 'local')
            throw new Error('Only local runs may resume with the CLI');
        const finished = await runWorkflow(client, run, options);
        console.log(`\n${JSON.stringify(finished, null, 2)}`);
        if (finished.status !== 'passed')
            process.exitCode = 1;
        return;
    }
    const workflow: unknown = JSON.parse(await readFile(args[0], 'utf8'));
    assertWorkflow(workflow);
    const cases = args[1] ? workflow.tests.filter(t => t.id === args[1]) : workflow.tests;
    if (!cases.length)
        throw new Error('No matching test cases');
    for (const test of cases) {
        if (controller.signal.aborted)
            break;
        const run = await client.startRun(workflow, test.id, 'local');
        const finished = await runWorkflow(client, run, options);
        console.log(`\n${JSON.stringify(finished, null, 2)}`);
        if (finished.status !== 'passed')
            process.exitCode = 1;
    }
}
main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
