# AWS Lambda · Invoke processor

This is a deliberately narrow JSON adapter contract for workflow tests. It is not the native provider protocol or a full service emulator. A simulation creates no resources and persists no state. A real endpoint must implement this exact JSON POST contract and perform provider authentication on its server. Never put credentials in these context files.

The function contract for this starter: for any nonempty functionName and valid event, normal processing echoes event.objectUri, returns processed true and message exactly "Processed " followed by event.objectUri. No object contents are loaded and no durable processing happens in simulation. A real adapter invokes the configured Lambda synchronously, parses its function payload, and treats FunctionError as failure even if AWS transport status is200. Normalize execution failure to503. Restrict allowed function names server-side; safeToFallback=false for side effects.

For unavailable scenarios return 503 {"error":"service_unavailable"}. For access-denied scenarios return 403 {"error":"access_denied"}. Otherwise use only the documented normal behavior.

Reference: https://docs.aws.amazon.com/lambda/latest/api/API_Invoke.html
