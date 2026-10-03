# Amazon S3 · Put object

This is a deliberately narrow JSON adapter contract for workflow tests. It is not the native provider protocol or a full service emulator. A simulation creates no resources and persists no state. A real endpoint must implement this exact JSON POST contract and perform provider authentication on its server. Never put credentials in these context files.

Normal: echo bucket and key; objectUri is s3:// plus bucket plus / plus key; accepted is true. The supplied content is the whole object. Do not calculate or fabricate an AWS ETag or claim that a simulated object can be fetched later. A real adapter must call S3 PutObject and return this normalized receipt only after success. Set safeToFallback=false for real writes.

For unavailable scenarios return 503 {"error":"service_unavailable"}. For access-denied scenarios return 403 {"error":"access_denied"}. Otherwise use only the documented normal behavior.

Reference: https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html
