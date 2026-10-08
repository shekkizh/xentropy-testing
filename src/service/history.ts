import type { ServiceAccount, ServiceCall } from './store.js';
import { safeActor } from './agent-auth.js';

export const RUN_OUTCOMES = ['passed', 'failed', 'cancelled', 'running', 'indeterminate', 'unknown', 'ready'] as const;
export type RunOutcome = typeof RUN_OUTCOMES[number];

/** A completed control-plane request can still contain a failed command. */
export function runOutcome(call: ServiceCall): RunOutcome {
  if (call.state === 'running') return 'running';
  if (call.state === 'indeterminate') return 'indeterminate';
  if (call.state === 'failed') return call.error?.code === 'hosted_workspace_aborted' ? 'cancelled' : 'failed';
  const state = call.workspaceResult?.record.state;
  if (state === 'passed' || state === 'failed' || state === 'cancelled') return state;
  if (state === 'ready' && call.operation === 'prepare') return 'ready';
  return 'unknown';
}

export function runSummary(call: ServiceCall, account: ServiceAccount) {
  const usage = call.workspaceResult?.preparation?.usage;
  const inferenceUsage = usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens, costUsd: usage.costUsd, ...(usage.partial === true ? { partial: true } : {}) } : null;
  return {
    id: call.id, workspaceId: call.workspaceId, actor: safeActor(call.actor),
    workspaceName: call.inputSpec?.name ?? call.workspaceResult?.record.name ?? account.workspaces[call.workspaceId]?.record.name ?? call.workspaceId,
    operation: call.operation, state: call.state, outcome: runOutcome(call), model: call.model ?? null,
    startedAt: call.startedAt, finishedAt: call.finishedAt ?? null,
    durationMs: typeof call.durationMs === 'number' && Number.isFinite(call.durationMs) && call.durationMs >= 0 ? call.durationMs : null,
    charge: call.charge ? { amountMicroUsd: call.charge.amountMicroUsd, rateVersion: call.charge.rateVersion, period: call.charge.period } : null,
    inferenceUsage,
    errorCode: call.error?.code ?? null, version: call.inputRevision ?? null,
  };
}

export function runDetail(call: ServiceCall, account: ServiceAccount) {
  const result = call.workspaceResult;
  const hosting = result?.hosting ?? call.failureHosting;
  return {
    ...runSummary(call, account),
    command: [...(call.inputSpec?.command ?? result?.record.command ?? [])],
    output: result?.record.output ?? null, error: call.error?.message ?? result?.record.error ?? null,
    logs: result?.record.logs?.map(log => ({ at: log.at, stream: log.stream, text: log.text })) ?? null,
    outputTruncated: result?.record.outputTruncated ?? null,
    events: (call.events ?? []).map(event => ({ at: event.at, type: event.type, message: event.message })),
    // Old results are not evidence of what was supplied before that operation.
    inputSpec: call.inputSpec ? structuredClone(call.inputSpec) : null,
    resultSpec: result?.spec ? structuredClone(result.spec) : null,
    hosting: hosting ? { provider: hosting.provider, sandboxName: hosting.sandboxName, isolation: hosting.isolation,
      persistent: hosting.persistent, cleanup: hosting.cleanup } : null,
  };
}

function totals(calls: ServiceCall[]) {
  const result = { operations: calls.length, runs: 0, preparations: 0,
    passed: 0, failed: 0, cancelled: 0, running: 0, indeterminate: 0, unknown: 0,
    passRate: null as number | null, averageDurationMs: null as number | null, creditsMicroUsd: 0, unpricedOperations: 0 };
  let duration = 0, durations = 0;
  for (const call of calls) {
    if (call.charge === null) result.unpricedOperations++;
    else result.creditsMicroUsd += call.charge.amountMicroUsd;
    if (call.operation === 'prepare') { result.preparations++; continue; }
    result.runs++;
    const outcome = runOutcome(call);
    if (outcome !== 'ready') result[outcome]++;
    if (typeof call.durationMs === 'number' && Number.isFinite(call.durationMs) && call.durationMs >= 0) {
      duration += call.durationMs; durations++;
    }
  }
  if (result.passed + result.failed) result.passRate = result.passed / (result.passed + result.failed) * 100;
  if (durations) result.averageDurationMs = duration / durations;
  return result;
}

/** The caller supplies only this account's calls, already narrowed to the requested period. */
export function runAnalytics(calls: ServiceCall[], account: ServiceAccount, days: number | null, from: string | null) {
  const grouped = new Map<string, ServiceCall[]>();
  const daily = new Map<string, { date: string; runs: number; passed: number; failed: number; cancelled: number }>();
  for (const call of calls) {
    const group = grouped.get(call.workspaceId) ?? [];
    group.push(call); grouped.set(call.workspaceId, group);
    if (call.operation !== 'run') continue;
    const date = call.startedAt.slice(0, 10);
    const day = daily.get(date) ?? { date, runs: 0, passed: 0, failed: 0, cancelled: 0 };
    day.runs++;
    const outcome = runOutcome(call);
    if (outcome === 'passed' || outcome === 'failed' || outcome === 'cancelled') day[outcome]++;
    daily.set(date, day);
  }
  return { days, from, totals: totals(calls),
    workspaces: [...grouped].map(([workspaceId, operations]) => {
      const latest = operations.reduce((a, b) => a.startedAt > b.startedAt ? a : b);
      const runTimes = operations.filter(call => call.operation === 'run').map(call => call.startedAt).sort();
      return { workspaceId, name: runSummary(latest, account).workspaceName, ...totals(operations), lastRunAt: runTimes.at(-1) ?? null };
    }).sort((a, b) => (b.lastRunAt ?? '').localeCompare(a.lastRunAt ?? '') || a.workspaceId.localeCompare(b.workspaceId)),
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}
