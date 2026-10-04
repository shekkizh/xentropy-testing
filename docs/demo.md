# Build, export, and run a workflow

This demo follows a document from an S3 adapter through EventBridge, Lambda,
and SQS. You create the workflow in a browser workspace, export its contracts
and context, import that file into a separate local runtime, and inspect a live
Codex execution trace. The four components simulate stateless JSON adapter
contracts; they do not create AWS resources or persist objects and messages.

## Start the demo

From this private repository, with Node.js 24+ and Codex access:

```sh
npm ci
npx codex login
CODEX_MODEL=gpt-6.1-sol npm run demo
```

Use any model available to your Codex account. `CODEX_MODEL` supplies a suggestion;
you can choose a different available model in the runtime's **Run flow** dialog.
The launcher serves current source assets, so `npm run build` is optional.

Open these two pages:

- [Browser workspace](http://127.0.0.1:4320/builder): create and export the flow.
- [Local Codex runtime](http://127.0.0.1:4321/builder): import and execute it.

The two ports keep browser drafts separate. Runtime data uses a fresh temporary
directory, preserving your usual Xentropy workspace. Ctrl+C closes both servers
and removes that temporary data; export the workspace and download the trace
first. To retain demo data, set `XENTROPY_DEMO_DATA_DIR` to a directory dedicated
to this demo. `XENTROPY_DEMO_BROWSER_PORT` and `XENTROPY_DEMO_RUNTIME_PORT` override
the default ports.

## Create a flow

1. In the browser workspace, open **Workflow options** (•••), then **Start an
   empty flow**. Name it **Document processing**.
2. Find **Amazon S3** in the component library and click **+ Add**. Set **Step ID**
   to `upload`. Keep the example request:

   ```json
   {"bucket":"demo-documents","key":"reports/q3.txt","content":"Quarterly report"}
   ```

   Keep **Codex** selected. Set **Actual source** to **Codex**, and **Expected
   body fields** to:

   ```json
   {"accepted":true,"objectUri":"s3://demo-documents/reports/q3.txt"}
   ```

3. Add **Amazon EventBridge** and name the step `publish`. Use this request:

   ```json
   {"bus":"documents","source":"documents.uploaded"}
   ```

   Click **+ Add binding**. Set **Input field** to `objectUri`, **From step** to
   `upload`, and **Output field** to `objectUri`. Assert:

   ```json
   {"accepted":true,"failedEntryCount":0}
   ```

4. Add **AWS Lambda** and name it `process`. Use
   `{"functionName":"process-document"}` as its request. Add the binding
   `event ← publish.event`. Assert:

   ```json
   {"processed":true,"message":"Processed s3://demo-documents/reports/q3.txt"}
   ```

5. Add **Amazon SQS** and name it `enqueue`. Use
   `{"queue":"processed-documents"}` as its request. Add the binding
   `message ← process.message`. Assert:

   ```json
   {"accepted":true,"message":"Processed s3://demo-documents/reports/q3.txt"}
   ```

6. Keep **HTTP status** at `200`, **Codex** mode, and **Actual source: Codex**
   for all four steps. Click **Validate**. The canvas should show four steps and
   three dependencies. **Contract & context** shows each component's spec;
   **View JSON** shows the workflow agents use too. Assertions are checked after
   execution and are never sent to Codex.

For a shorter demonstration, choose **Document pipeline** from **Workflow
template**. It loads the same contracts, bindings, and assertions.

## Export, import, and execute

1. Click **Export workspace**. Save `xentropy-workspace.json` locally. The file
   includes component contracts, selected context documents, input bindings,
   and response assertions.
2. Switch to the local runtime at `http://127.0.0.1:4321/builder`. Click **Import**
   and choose that downloaded file. The same four-step flow appears.
3. Click **Run flow**, choose an available Codex model, and click **Save workspace
   & run**. The runtime validates and saves the complete workspace, then invokes
   Codex separately for each component.
4. Wait for the trace to show **passed** on all four steps. Expand **Resolved
   input, response & trace** to inspect upstream data, actual outputs, execution
   source, and duration. The last response should include:

   ```json
   {"queue":"processed-documents","message":"Processed s3://demo-documents/reports/q3.txt","accepted":true}
   ```

5. Click **Download trace** and save the download as `xentropy-run.json`.

A model or authorization error appears in the trace as a failed run. Resolve it
and run again; a completed demo requires an actual **passed** trace.

## Run the export as a second user

The public core runs the same export without this private platform. In another
project with Node.js 22+, install it and use your own Codex login:

```sh
npm install https://github.com/shekkizh/xentropy-core/releases/download/v0.1.0/xentropy-core-0.1.0.tgz --allow-remote=root
npx codex login
npx xentropy validate xentropy-workspace.json
npx xentropy run xentropy-workspace.json --model YOUR_MODEL --trace workflow-trace.json
```

The CLI preserves resolved inputs, actual responses and assertion failures.
See the [open-source core guide](https://github.com/shekkizh/xentropy-core#readme).

## Recorded artifacts

To record the full flow again, keep `npm run demo` running in one terminal. In a
second terminal in this repository, run:

```sh
npm run demo:record
```

The recorder requires `ffmpeg` on `PATH` and the Playwright CLI wrapper supplied
by the Codex Playwright skill at
`$HOME/.codex/skills/playwright/scripts/playwright_cli.sh`. The wrapper uses
`npx` to run `@playwright/cli`, and its headed browser must be available. To use
a wrapper installed elsewhere, provide its executable path:

```sh
PLAYWRIGHT_CLI=/absolute/path/to/playwright_cli.sh npm run demo:record
```

The recording uses the local runtime's configured default model. To choose a
different available model for that recording, set it in the second terminal:

```sh
XENTROPY_DEMO_MODEL=gpt-6.1-sol npm run demo:record
```

The recorder selects `XENTROPY_DEMO_MODEL`, then `CODEX_MODEL` from its own
environment, then `codex-default` (the running runtime's configured default).
If you changed the demo ports, give the recording command the same
`XENTROPY_DEMO_BROWSER_PORT` and `XENTROPY_DEMO_RUNTIME_PORT` values. It uses a
dedicated browser session named `xentropy-demo-recording` and clears that
session's browser-workspace draft before creating the flow.

The script downloads the workspace through the UI, imports that exact file into
the local runtime, waits for all four steps to pass, and downloads their actual
execution trace. It checks that each result came from Codex and that the final
step's message came from the preceding step before producing the MP4. A failed
run stops the recording command; it retains the browser recording for inspection.

The demonstration and its exported evidence are saved together in
`output/playwright/demo/`:

- [Demo video](../output/playwright/demo/workflow-demo.mp4)
- [Original browser recording](../output/playwright/demo/workflow-demo.webm)
- [Exported workspace](../output/playwright/demo/xentropy-workspace.json)
- [Live execution trace](../output/playwright/demo/xentropy-run.json)
- [Verification summary](../output/playwright/demo/verification.json)
- Screenshots of the created flow, passed run, final response, and completed flow.

Subsequent recordings overwrite the video, exports, verification summary,
screenshots, and `recording.log` in that directory. Scene scripts and the log
also remain there to help inspect a recording failure.

The recording shows browser creation, a real download/import handoff, local
model selection, execution, and trace inspection. The video and trace document
that particular run; they do not establish fidelity for every possible input.
