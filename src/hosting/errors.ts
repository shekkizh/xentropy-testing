export class HostedExecutionError extends Error {
  constructor(public readonly code: string, message: string, public readonly sandboxName?: string, public readonly status?: number) { super(message); }
}
