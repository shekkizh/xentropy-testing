// Historical benchmark fixture; never imported by the product runtime.
export function workspacePreparationPrompt(instructions: string) {
  return `Prepare the software services and end-to-end workflow described below in this working directory. Read the supplied documentation, instructions, source code, schemas, fixtures, and binary files as needed using your coding tools. Implement or adapt the service components with ordinary executable code.

Preserve the specified native interfaces and payloads: HTTP methods, routes, query strings, headers, RPC formats, CBOR, text, and binary data must work directly with the client's existing protocol. Do not require the user to convert traffic to JSON or author input/output schemas. Use existing code and dependencies where useful. When details are missing, choose a simple reasonable implementation and record your assumptions.

Create run.sh as a reproducible entry point, or preserve the supplied launch command. If tests are requested, run.sh should start the required services, run the actual clients/tests, propagate their exit status, and stop child processes. If a long-running service is requested, run.sh should keep it in the foreground, bind to loopback by default, and print its address. Keep service processes in the launch process group; do not daemonize. Use ephemeral ports where practical. Files and state in this directory persist between runs.

You may edit files, execute commands, and install necessary dependencies. Install dependencies inside this workspace (for example node_modules or .venv), and record their installation in the reproducible entry point or setup instructions. Do not rely on pip --user, global installs, or preparation HOME: preparation has a temporary home that will be removed before Run. The execution host controls isolation and available tooling. Write only within the supplied workspace; you may also read explicitly supplied external context paths. Do not access unrelated host files, credentials, or services. Do not leave servers running after preparation. Verify what you can during preparation, then explain the generated entry point, assumptions, and verification results in ordinary text. Never claim a test passed unless you ran it successfully.

USER INSTRUCTIONS:\n${instructions}`;
}
