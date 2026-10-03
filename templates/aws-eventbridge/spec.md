# Amazon EventBridge · Publish event

This is a deliberately narrow JSON adapter contract for workflow tests. It is not the native provider protocol or a full service emulator. A simulation creates no resources and persists no state. A real endpoint must implement this exact JSON POST contract and perform provider authentication on its server. Never put credentials in these context files.

Normal: accepted true, failedEntryCount 0, event contains the provided source and objectUri. This receipt says the adapter accepted publication, not that a target ran. The real adapter calls PutEvents with one entry and checks its per-entry error and FailedEntryCount; provider HTTP 200 alone is insufficient. Normalize an entry failure to status503 service_unavailable. No routing or delivery is performed in simulation. safeToFallback=false for real publication.

For unavailable scenarios return 503 {"error":"service_unavailable"}. For access-denied scenarios return 403 {"error":"access_denied"}. Otherwise use only the documented normal behavior.

Reference: https://docs.aws.amazon.com/eventbridge/latest/APIReference/API_PutEvents.html
