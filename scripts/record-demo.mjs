import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Record actual UI actions with the Playwright CLI. Start `npm run demo` first.
const execute = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'output/playwright/demo');
const cli = process.env.PLAYWRIGHT_CLI ?? join(homedir(), '.codex/skills/playwright/scripts/playwright_cli.sh');
const session = 'xentropy-demo-recording';
const browserURL = `http://127.0.0.1:${process.env.XENTROPY_DEMO_BROWSER_PORT ?? 4320}/builder`;
const runtimeURL = `http://127.0.0.1:${process.env.XENTROPY_DEMO_RUNTIME_PORT ?? 4321}/builder`;
const model = process.env.XENTROPY_DEMO_MODEL ?? process.env.CODEX_MODEL ?? 'codex-default';
const workspacePath = join(output, 'xentropy-workspace.json');
const tracePath = join(output, 'xentropy-run.json');
let recording = false;
let sceneNumber = 0;
await mkdir(output, { recursive: true });
for (const filename of ['workflow-demo.mp4', 'workflow-demo.webm', 'xentropy-workspace.json', 'xentropy-run.json', 'verification.json']) {
  await rm(join(output, filename), { force: true });
}
await writeFile(join(output, 'recording.log'), '');

async function command(...args) {
  const { stdout, stderr } = await execute(cli, [`--session=${session}`, ...args], { cwd: root, timeout: 300_000, maxBuffer: 2 * 1024 * 1024 });
  if (/### Error/.test(stdout)) throw new Error(stdout);
  await writeFile(join(output, 'recording.log'), `${args[0]}\n${stdout}${stderr}\n`, { flag: 'a' });
  return stdout;
}
async function scene(code) {
  // Snapshot each scene before using known, inspected UI controls.
  await command('snapshot');
  const filename = join(output, `scene-${++sceneNumber}.js`);
  await writeFile(filename, `async (page) => {\n${code}\n}`);
  return command('run-code', '--filename', filename);
}
async function chapter(title, description) {
  console.log(title);
  await command('video-chapter', title, '--description', description, '--duration', '2500');
}
const json = value => JSON.stringify(value, null, 2);
const literal = value => JSON.stringify(value);
const actionHelpers = `
  const pause = () => page.waitForTimeout(650);
  const click = async selector => { await page.locator(selector).click(); await pause(); };
  const fill = async (selector, value) => { await page.locator(selector).fill(value); await pause(); };
`;

try {
  await command('open', browserURL, '--headed');
  await command('resize', '1600', '1000');
  // This is a dedicated recording session. Clear only its demo-origin draft.
  await command('localstorage-delete', 'xentropy.builder.workspace.v1');
  await command('reload');
  await scene(`await page.locator('#component-library [data-add-component="aws-s3"]').waitFor();`);
  await command('video-start', join(output, 'workflow-demo.webm'), '--size', '1600x1000', '--fps', '25', '--cursor');
  recording = true;
  await chapter('01 / Create a workflow', 'Start with an empty canvas. Add contracts and context from the component library.');
  await scene(`${actionHelpers}
    await click('#workflow-menu-button'); await click('#clear-flow');
    await fill('#workflow-name', 'Document processing demo');
    await page.locator('#workflow-name').press('Tab');
    await fill('#component-search', 'aws');
    await click('[data-add-component="aws-s3"]');
    await fill('#step-id', 'upload'); await page.locator('#step-id').press('Tab');
    await page.locator('#expect-source').selectOption('codex');
    await fill('#expect-body', ${literal(json({ accepted: true, objectUri: 's3://demo-documents/reports/q3.txt' }))});
    await page.locator('#expect-body').press('Tab');
    await click('#contract-tab'); await page.waitForTimeout(1800);
    await click('#inspector [data-edit-component="aws-s3"]'); await page.waitForTimeout(2500);
    await click('[aria-label="Close component editor"]'); await click('#step-tab');
  `);
  await chapter('02 / Connect the steps', 'Bind each upstream response to the next request. Assertions check the actual results.');
  const steps = [
    { component: 'aws-eventbridge', id: 'publish', input: { bus: 'documents', source: 'documents.uploaded' }, field: 'objectUri', expect: { accepted: true, failedEntryCount: 0 } },
    { component: 'aws-lambda', id: 'process', input: { functionName: 'process-document' }, field: 'event', expect: { processed: true, message: 'Processed s3://demo-documents/reports/q3.txt' } },
    { component: 'aws-sqs', id: 'enqueue', input: { queue: 'processed-documents' }, field: 'message', expect: { accepted: true, message: 'Processed s3://demo-documents/reports/q3.txt' } },
  ];
  for (const step of steps) {
    console.log(`Adding ${step.id}`);
    await scene(`${actionHelpers}
      await click('[data-add-component="${step.component}"]');
      await fill('#step-id', '${step.id}'); await page.locator('#step-id').press('Tab');
      await click('#add-binding');
      await fill('[data-binding-target]', '${step.field}');
      await fill('[data-binding-field]', '${step.field}');
      await page.locator('[data-binding-field]').press('Tab');
      await fill('#step-input', ${literal(json(step.input))});
      await page.locator('#step-input').press('Tab');
      await page.locator('#expect-source').selectOption('codex');
      await fill('#expect-body', ${literal(json(step.expect))});
      await page.locator('#expect-body').press('Tab');
      await page.waitForTimeout(1500);
    `);
  }
  await chapter('03 / Export locally', 'One JSON file carries the workflow, contracts, selected context, bindings, and assertions.');
  await scene(`${actionHelpers}
    await click('#validate-workflow');
    if (!(await page.locator('#validation-message').textContent()).includes('Flow structure is valid.')) throw new Error('Created workflow is invalid');
    await page.locator('#inspector').evaluate(el => el.scrollTop = 0);
    await page.waitForTimeout(1600);
    await page.screenshot({path: ${literal(join(output, 'created-workflow.png'))}});
    await click('#view-json'); await page.waitForTimeout(2200);
    const download = page.waitForEvent('download'); await click('#json-export');
    await (await download).saveAs(${literal(workspacePath)});
    await page.waitForTimeout(1500); await click('[aria-label="Close workflow JSON"]');
    await click('#runtime-help'); await page.waitForTimeout(2200);
    await click('[aria-label="Close runtime information"]');
  `);
  const workspace = JSON.parse(await readFile(workspacePath, 'utf8'));
  if (workspace.format !== 'xentropy-workspace' || workspace.workflow.steps.length !== 4 || workspace.workflow.steps.slice(1).some(step => Object.keys(step.bindings ?? {}).length !== 1)) throw new Error('Incomplete UI export');
  await chapter('04 / Import into the local runtime', 'Open the local builder and import the same downloaded workspace. Choose your Codex model.');
  await command('goto', runtimeURL);
  await scene(`${actionHelpers}
    await page.waitForFunction(() => document.querySelector('#environment-label')?.textContent === 'Local Codex workspace', null, {timeout: 15000});
    await click('#import-workspace');
  `);
  // Use the CLI's modal handler so its file-chooser state is cleared too.
  await command('upload', workspacePath);
  await scene(`${actionHelpers}
    await page.locator('[data-select-step="enqueue"]').waitFor(); await page.waitForTimeout(2000);
    await click('#runtime-help');
    await fill('#run-model', ${literal(model)}); await page.waitForTimeout(1800);
  `);
  await chapter('05 / Run and inspect', 'The local runtime calls Codex for all four components and validates every response.');
  await scene(`${actionHelpers}
    await click('#runtime-start-run');
    await page.locator('.run-summary-line').waitFor();
    await page.waitForFunction(() => document.querySelector('.run-summary-line .badge')?.textContent !== 'running', null, {timeout: 180000});
    const state = await page.locator('.run-summary-line .badge').textContent();
    if (state !== 'passed') throw new Error('Live workflow failed: ' + await page.locator('#run-content').textContent());
    await page.waitForTimeout(2500);
    await page.screenshot({path: ${literal(join(output, 'passed-run.png'))}});
    await click('[data-trace-detail="enqueue"] summary');
    await page.locator('[data-trace-detail="enqueue"] pre').scrollIntoViewIfNeeded();
    await page.waitForTimeout(4500);
    await page.screenshot({path: ${literal(join(output, 'final-response.png'))}});
    const download = page.waitForEvent('download'); await click('#download-run');
    await (await download).saveAs(${literal(tracePath)});
    await click('[aria-label="Close execution trace"]');
    await page.locator('#inspector').evaluate(el => el.scrollTop = 0);
    await page.waitForTimeout(2200);
    await page.screenshot({path: ${literal(join(output, 'completed-workflow.png'))}});
  `);
  const trace = JSON.parse(await readFile(tracePath, 'utf8'));
  if (trace.state !== 'passed' || Object.values(trace.steps).length !== 4 || Object.values(trace.steps).some(step => step.state !== 'passed' || step.result?.trace?.source !== 'codex')) throw new Error('Trace did not confirm four actual Codex responses');
  if (trace.steps.enqueue.input.message !== trace.steps.process.result.body.message) throw new Error('Upstream binding was not resolved');
  await writeFile(join(output, 'verification.json'), json({ recordedAt: new Date().toISOString(), runId: trace.id, model: trace.model, state: trace.state, workspaceFormat: workspace.format, steps: Object.entries(trace.steps).map(([id, step]) => ({ id, state: step.state, source: step.result.trace.source, status: step.result.status, durationMs: step.result.trace.durationMs })), result: trace.steps.enqueue.result.body }));
  await chapter('Complete / Portable and verified', 'Four steps passed. Workspace and execution trace are downloaded alongside this recording.');
} finally {
  if (recording) await command('video-stop');
  await command('close');
}
await execute('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', join(output, 'workflow-demo.webm'), '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(output, 'workflow-demo.mp4')], { cwd: root, timeout: 300_000 });
console.log(`Video → ${join(output, 'workflow-demo.mp4')}`);
console.log(`Workspace → ${workspacePath}`);
console.log(`Trace → ${tracePath}`);
