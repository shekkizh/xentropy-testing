# Managed service information boundary

This boundary applies to the managed component sandbox service. It uses the
pinned core prerelease installed as `@xentropy/service-core`, staged separately
in `dist-service-core/` by `npm run build:service-core`. Introducing this service
does not change the existing local workflow platform's core package or establish
the same boundary for every other execution path.

The control plane stores a component's contract and explicitly selected context
documents as an immutable revision. It validates the request, resolves a typed
scenario to local observations, and sends an admitted invocation to a fresh
Vercel Sandbox microVM. The service runs simulation only; real endpoint routing
is stripped from the package passed to the worker.

## What reaches the model

The service core projects a small provider view:

- Input and supported response schemas, with schema annotations removed.
- Selected component-local behavior documents as text, without their filenames.
- The JSON request input.
- Validated local observations.

Literal API property names, `const` values, and `enum` values remain intact.
Removing an annotation does not rewrite the business data represented by the
schema. Output-schema inputs to the provider use the same annotation removal.

Component IDs, versions, descriptions, operation labels and native paths,
revision IDs, real endpoint URLs, fallback settings, scenario labels and prose,
account identities, bearer credentials, subscription/usage records, workflow
topology, expected outputs, assertions, and grading feedback are kept outside
the model's component view. The control plane and worker use some of this
metadata for validation and evidence, but it is not part of the provider prompt
or output schema.

The operator's OpenAI credential is provided to the restricted Codex runtime for
authentication. It is not behavior context, an API input, or a credential granted
to the calling agent. The worker executes trusted staged runtime code; uploaded
documents and selected source files are treated as text rather than executable
repository scripts.

## Typed observations

An optional `environment` contract declares observation fields, their schema,
and defaults. A scenario is a private preset of those values. For example:

```json
{
  "environment": {
    "schema": {
      "type": "object",
      "additionalProperties": false,
      "required": ["carrierAvailable"],
      "properties": {"carrierAvailable": {"type": "boolean"}}
    },
    "defaults": {"carrierAvailable": true}
  },
  "scenarios": {
    "carrier_outage": {
      "description": "Private case label for the evaluator",
      "observations": {"carrierAvailable": false}
    }
  }
}
```

Selecting `carrier_outage` supplies `{"carrierAvailable":false}` to the
component's provider view. The scenario label and description stay private to
the harness. Presets replace the observation values rather than merging with
defaults. Undeclared or schema-invalid observations fail before admission and
inference. Legacy description-only scenarios cannot be selected for execution.

Keep business rules in the selected documents and grading logic in the calling
evaluation harness. Arbitrary source text or request data can itself contain
evaluation hints; the projection cannot remove those without changing the
caller-supplied meaning. Review the text included in a component package.

## Execution and retained data

Each admitted invocation has a fresh microVM and an ephemeral restricted Codex
session. The service does not share simulated state between calls, execute the
component's real URL, or carry grading feedback into a later invocation. The
restricted adapter disables project-document discovery and host tools, and
uses neutral session setup with an allowlisted runtime environment.

The control-plane ledger retains component packages and terminal execution
results, which can contain request/response material. Protect its persistent
data directory. The account's `/v1/usage` response contains execution metadata
and available provider-reported usage, without component documents or raw
input/output bodies. Invoking a component sends its selected behavior text
and request input to the configured model provider.

Idempotency belongs to the control plane: replaying a retained terminal request
does not run another model sample. A new deliberate sample requires a new key.
Interrupted executions are indeterminate and keep their quota reservation;
the service does not silently repeat them.

## What this boundary establishes

The projection keeps setup-controlled evaluation metadata out of provider
prompt/schema inputs. It does not guarantee that a model cannot infer that an
interaction is artificial, and the model provider's own system context is
outside this application's control. Schema validity checks response structure;
behavioral correctness still needs independent assertions and repeated live
evaluations.

Typed observations describe local service conditions. They are not a distributed
transport simulator, durable world state, independent clock, queue-redelivery
model, or stateful RL episode. A fresh sandbox is an execution isolation boundary,
not evidence of general fidelity to the real software. Remote provider launches
and cleanup need their own live verification before being reported as successful.

See [service setup and API](sandbox-service.md) for free-pilot limits, operator
configuration, credential handling, and recovery.
