# Amazon SQS · Send message

This is a deliberately narrow JSON adapter contract for workflow tests. It is not the native provider protocol or a full service emulator. A simulation creates no resources and persists no state. A real endpoint must implement this exact JSON POST contract and perform provider authentication on its server. Never put credentials in these context files.

Normal: echo queue and message; accepted true. Queue is a logical name resolved by the real adapter. This contract does not model delivery, visibility timeouts, FIFO deduplication, receive, or delete. Do not fabricate an AWS MessageId or checksum. A real adapter calls SendMessage and normalizes a successful receipt; failures use declared error responses. No message persists in simulation. safeToFallback=false for real publication.

For unavailable scenarios return 503 {"error":"service_unavailable"}. For access-denied scenarios return 403 {"error":"access_denied"}. Otherwise use only the documented normal behavior.

Reference: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/APIReference/API_SendMessage.html
