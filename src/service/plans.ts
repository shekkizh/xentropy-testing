export const SERVICE_PLANS = [
  { id: 'free', name: 'Free pilot', monthlyPriceUsd: 0, monthlyCalls: 10, dailyCalls: 2, callsPerMinute: 1, concurrency: 1 }
] as const;
export type PlanId = typeof SERVICE_PLANS[number]['id'];
export function servicePlan(id: string) {
  const plan = SERVICE_PLANS.find(plan => plan.id === id);
  if (!plan) throw new Error('Only the free pilot is available. Subscriptions are coming soon.');
  return plan;
}
export const planCatalog = () => ({ status: 'coming-soon', currency: 'USD', billingActive: false,
  subscriptions: { status: 'coming-soon', contact: 'mailto:info.detextit@gmail.com?subject=Xentropy%20sandbox%20service' },
  assignment: 'operator', meter: 'admitted-execution-calls', period: 'UTC-calendar-month',
  executionFunding: 'operator-funded-invite-only-pilot', plans: SERVICE_PLANS });
