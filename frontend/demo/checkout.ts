export type ScenarioId = 'ready' | 'shortage' | 'outage';
export type Delivery = 'standard' | 'express';
export type StepId = 'inventory' | 'pricing' | 'shipping' | 'checkout';
export type Step = {
  id: StepId;
  title: string;
  detail: string;
  status: 'passed' | 'failed' | 'skipped';
  method: 'GET' | 'POST';
  path: string;
  code: number | null;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
};
export const scenarios: { id: ScenarioId; name: string; description: string; quantity: number }[] = [
  { id: 'ready', name: 'Successful checkout', description: 'Everything the order needs is available.', quantity: 2 },
  { id: 'shortage', name: 'Low inventory', description: 'The order asks for more than is in stock.', quantity: 5 },
  { id: 'outage', name: 'Shipping unavailable', description: 'The carrier cannot return a shipping quote.', quantity: 2 },
];
export const money = (value: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
export function simulateCheckout(scenario: ScenarioId, quantity: number, delivery: Delivery) {
  const available = scenario === 'shortage' ? 2 : 12;
  const subtotal = quantity * 24;
  const shipping = delivery === 'express' ? 12 : 6;
  const stockOk = quantity <= available;
  const shippingOk = stockOk && scenario !== 'outage';
  const success = stockOk && shippingOk;
  const steps: Step[] = [
    { id: 'inventory', title: 'Check inventory', detail: stockOk ? `${available} available · ${quantity} requested` : `Only ${available} available · ${quantity} requested`, status: stockOk ? 'passed' : 'failed', method: 'GET', path: '/inventory/field-notebook', code: stockOk ? 200 : 409, request: { sku: 'field-notebook', quantity }, response: stockOk ? { sku: 'field-notebook', available, sufficient: true } : { error: 'INSUFFICIENT_STOCK', available, requested: quantity } },
    { id: 'pricing', title: 'Calculate price', detail: stockOk ? `${quantity} × $24.00 = ${money(subtotal)}` : 'Waiting for available inventory', status: stockOk ? 'passed' : 'skipped', method: 'POST', path: '/pricing/quote', code: stockOk ? 200 : null, request: { sku: 'field-notebook', quantity, currency: 'USD' }, response: stockOk ? { unitPrice: 24, quantity, subtotal, currency: 'USD' } : { skipped: 'Inventory check failed' } },
    { id: 'shipping', title: 'Get shipping quote', detail: !stockOk ? 'Waiting for available inventory' : shippingOk ? `${delivery === 'express' ? 'Express' : 'Standard'} delivery · ${money(shipping)}` : 'Carrier returned an unavailable response', status: !stockOk ? 'skipped' : shippingOk ? 'passed' : 'failed', method: 'POST', path: '/shipping/quote', code: !stockOk ? null : shippingOk ? 200 : 503, request: { destination: 'US', delivery, quantity }, response: !stockOk ? { skipped: 'Inventory check failed' } : shippingOk ? { service: delivery, amount: shipping, currency: 'USD' } : { error: 'CARRIER_UNAVAILABLE', retryable: true } },
    { id: 'checkout', title: 'Create order', detail: success ? `Order confirmed · ${money(subtotal + shipping)}` : 'No order created · inventory unchanged', status: success ? 'passed' : 'skipped', method: 'POST', path: '/checkout', code: success ? 201 : null, request: { sku: 'field-notebook', quantity, delivery }, response: success ? { orderId: 'demo-order-001', status: 'confirmed', subtotal, shipping, total: subtotal + shipping, inventoryRemaining: available - quantity } : { skipped: 'A dependency failed', orderCreated: false, inventoryRemaining: available } },
  ];
  return { success, steps, available, remaining: success ? available - quantity : available, subtotal, shipping, total: subtotal + shipping, quantity, delivery, scenario };
}
export type CheckoutResult = ReturnType<typeof simulateCheckout>;
