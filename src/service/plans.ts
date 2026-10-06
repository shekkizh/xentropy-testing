import { createHash } from 'node:crypto';

export const SERVICE_PLANS = [
  { id: 'free', name: 'Free subscription', monthlyPriceUsd: 0, monthlyCreditMicroUsd: 5_000_000 }
] as const;
export type PlanId = typeof SERVICE_PLANS[number]['id'];
export const CREDIT_CHARGE_POLICY = 'charged-at-admission-including-failed-and-indeterminate';
export interface CreditRate { amountMicroUsd: number; rateVersion: string }
export interface ModelCreditRate extends CreditRate { model: string }
function creditRate(amountMicroUsd: number, operation: 'prepare' | 'run', model?: string): CreditRate {
  if (!Number.isSafeInteger(amountMicroUsd) || amountMicroUsd <= 0) throw new Error('Operation credit rates must be positive integer micro-USD amounts.');
  return { amountMicroUsd, rateVersion: createHash('sha256').update(JSON.stringify({ operation, model: model ?? null, amountMicroUsd, unit: 'micro-USD', chargePolicy: CREDIT_CHARGE_POLICY })).digest('hex') };
}
export function modelCreditTariffs(value: Readonly<Record<string, number>> = {}): ModelCreditRate[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Model credit rates must map model IDs to positive integer micro-USD amounts.');
  return Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([model, amountMicroUsd]) => {
    if (!model.trim() || model !== model.trim() || model.length > 128 || /[\x00-\x1f]/.test(model)) throw new Error('Credit rates require valid model IDs.');
    return { model, ...creditRate(amountMicroUsd, 'prepare', model) };
  });
}
export const runCreditTariff = (amountMicroUsd?: number): CreditRate | null => amountMicroUsd === undefined ? null : creditRate(amountMicroUsd, 'run');
export function servicePlan(id: string) {
  const plan = SERVICE_PLANS.find(plan => plan.id === id);
  if (!plan) throw new Error('Only the free subscription is available. Paid subscriptions are coming soon.');
  return plan;
}
export function creditPricing(prepareRates: readonly ModelCreditRate[], runRate: CreditRate | null) {
  return { kind: 'fixed-workspace-operation-credit', unit: 'micro-USD', prepareRates, runRate };
}
export const planCatalog = (prepareRates: readonly ModelCreditRate[] = [], runRate: CreditRate | null = null) => ({ status: 'available', currency: 'USD', billingActive: false,
  subscriptions: { free: 'available', paid: 'coming-soon', contact: 'mailto:info.detextit@gmail.com?subject=Xentropy%20sandbox%20service' },
  assignment: 'operator', meter: 'simulation-credit', period: 'UTC-calendar-month', rollover: false,
  chargePolicy: CREDIT_CHARGE_POLICY, pricing: creditPricing(prepareRates, runRate),
  executionFunding: 'operator-funded-free-subscription', plans: SERVICE_PLANS });
