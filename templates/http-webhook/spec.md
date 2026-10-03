# HTTP webhook · Deliver notification

This is a deliberately narrow JSON adapter contract for workflow tests. It is not the native provider protocol or a full service emulator. A simulation creates no resources and persists no state. A real endpoint must implement this exact JSON POST contract and perform provider authentication on its server. Never put credentials in these context files.

Normal: echo topic and delivered true. In simulation this means the receiving service would accept the notification, not that any message was sent. A real adapter posts the payload to a preconfigured webhook, stores credentials outside this context, checks the HTTP result, and returns this normalized response. safeToFallback=false for real delivery. No URL or authentication is accepted from the invocation payload.

For unavailable scenarios return 503 {"error":"service_unavailable"}. For access-denied scenarios return 403 {"error":"access_denied"}. Otherwise use only the documented normal behavior.

Reference: https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Methods/POST
