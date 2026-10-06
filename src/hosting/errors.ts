export interface HostedFailureEvidence {
  provider: 'vercel-sandbox'; sandboxName: string; isolation: 'per-workspace-microvm';
  persistent: false; cleanup: 'stopped' | 'unconfirmed';
}
export class HostedExecutionError extends Error {
  constructor(public readonly code: string, message: string, public readonly sandboxName?: string, public readonly status?: number,
    public readonly hosting?: HostedFailureEvidence) { super(message); }
}
