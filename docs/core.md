# Public Xentropy core

The reusable runtime is maintained in the public
[shekkizh/xentropy-core](https://github.com/shekkizh/xentropy-core) repository under
Apache-2.0. The platform installs that package; it no longer maintains a copy of
the component loader, Codex simulator, execution policy, or workflow engine.

## Run an exported workspace without this platform

In a separate project with Node.js 22+:

```sh
npm install https://github.com/shekkizh/xentropy-core/releases/download/v0.1.0/xentropy-core-0.1.0.tgz --allow-remote=root
npx xentropy validate ./xentropy-workspace.json
npx codex login
npx xentropy run ./xentropy-workspace.json \
  --model <your-model-id> --trace ./workflow-trace.json
```

Each user supplies their own authentication and chooses a model available to their
account. The JSON export includes contracts, selected text context, workflow
inputs, bindings, scenarios, and assertions. It contains no credentials. The CLI
does not require a browser, platform server, registration, or access to this
private repository. It preserves resolved inputs and actual responses in its
trace, including failures.

The public repo includes a document-pipeline workspace and clean-consumer tests.
Its [README](https://github.com/shekkizh/xentropy-core#readme) documents the API,
execution modes, limits, authentication, and installation. GitHub releases provide
an npm-installable tarball as well. Registry publication is separate; installing
`@xentropy/core` by its registry name is not yet supported.

## Platform dependency and hosting

All platform/runtime imports use `@xentropy/core`. The app-server adapter uses
`@xentropy/core/sandbox` for the same fixed Codex policy. Platform storage,
authentication, agent registration, the visual builder, demos, and Vercel
provisioning stay in this repository.

`npm run build:core` stages the **installed** package into `dist-core/` for the
optional hosted worker. It copies compiled modules, declarations, README,
LICENSE, and NOTICE; it does not compile or maintain core source here. The hosted
worker still uses the same core and enforces its own credentials, isolation,
network allowlists, cancellation, and lifecycle policy.

To change core behavior, contribute to the public core repo, run its unit and
packed-consumer tests, create a release, and update this platform's dependency.
Platform regressions verify that the installed package accepts the template
library and that hosted staging can execute that installed core.
