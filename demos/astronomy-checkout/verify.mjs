import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { grpc, client, rpc, metadata } from './grpc.mjs';
const root = fileURLToPath(new URL('.', import.meta.url));
const candidate = resolve(root, process.argv[2] || 'reference/payment.mjs');
if (!existsSync(candidate)) throw new Error(`Payment implementation missing: ${candidate}. Follow instructions.md.`);
const temporary = mkdtempSync(join(tmpdir(), 'astronomy-checkout-'));
const children = [], clients = [], statePaths = [];
const scenarios = [];
let assertions = 0;
const eq = (actual, expected, message) => { assert.deepEqual(actual, expected, message); assertions++; };
const ok = (condition, message) => { assert.ok(condition, message); assertions++; };
const isUuid = value => /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(value);
function events(userId) {
  return statePaths.flatMap(path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [])
    .filter(event => event.userId === userId).sort((a, b) => BigInt(a.atNs) < BigInt(b.atNs) ? -1 : 1);
}
function connect(name, port) { const c = client(name, port); clients.push(c); return c; }
async function start(name, script, extra = []) {
  const state = join(temporary, `${name}.jsonl`); statePaths.push(state);
  const process = spawn(globalThis.process.execPath, [script, '--port', '0', '--state', state, ...extra], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(process);
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    const timer = setTimeout(() => reject(new Error(`${name} did not become ready: ${stderr}`)), 10000);
    process.stderr.on('data', chunk => { stderr += chunk; });
    process.stdout.on('data', chunk => {
      stdout += chunk;
      for (const line of stdout.split('\n')) {
        try { const msg = JSON.parse(line); if (msg.ready && msg.port > 0) { clearTimeout(timer); resolve(msg.port); } } catch {}
      }
    });
    process.once('exit', code => { clearTimeout(timer); reject(new Error(`${name} exited (${code}): ${stderr}`)); });
  });
}
const card = (number = '4111111111111111', year = 2099) => ({ creditCardNumber: number,
  creditCardCvv: 123, creditCardExpirationYear: year, creditCardExpirationMonth: 12 });
const address = { streetAddress: '1 Observatory Way', city: 'Seattle', state: 'WA', country: 'US', zipCode: '98101' };
try {
  let upstreamOracle = null;
  if (existsSync(join(root, 'reference/upstream-oracle.mjs'))) {
    upstreamOracle = await (await import('./reference/upstream-oracle.mjs')).runUpstreamOracle();
    assertions += upstreamOracle.cases.length;
  }
  const storePort = await start('store', 'services/store.mjs');
  const shippingPort = await start('shipping', 'services/shipping.mjs');
  const paymentPort = await start('payment', candidate);
  const checkoutPort = await start('checkout', 'services/checkout.mjs',
    ['--store', String(storePort), '--shipping', String(shippingPort), '--payment', String(paymentPort)]);
  const cart = connect('CartService', storePort), checkout = connect('CheckoutService', checkoutPort), payment = connect('PaymentService', paymentPort);
  async function seed(userId, items) {
    for (const item of items) await rpc(cart, 'addItem', { userId, item }, metadata(userId));
    eq((await rpc(cart, 'getCart', { userId })).items, items, 'cart is seeded through gRPC');
  }
  async function place(userId, request = {}, injectedFault = '') {
    return rpc(checkout, 'placeOrder', { userId, userCurrency: 'USD', address, email: 'observer@example.test', creditCard: card(), ...request }, metadata(userId, injectedFault), 3000);
  }
  const basket = [{ productId: 'telescope', quantity: 2 }, { productId: 'star-map', quantity: 3 }];
  const user = 'successful-mixed-basket';
  await seed(user, basket);
  const receipt = await place(user);
  ok(isUuid(receipt.order.orderId), 'order UUID');
  ok(/^ASTRO-[0-9a-f-]{36}$/.test(receipt.order.shippingTrackingId), 'tracking ID');
  eq(receipt.order.shippingCost, { currencyCode: 'USD', units: '7', nanos: 750000000 }, 'quote is based on five items');
  eq(receipt.order.items.map(line => line.cost), [
    { currencyCode: 'USD', units: '259', nanos: 500000000 }, { currencyCode: 'USD', units: '25', nanos: 875000000 },
  ], 'line totals use exact nanounits');
  eq((await rpc(cart, 'getCart', { userId: user })).items, [], 'successful checkout clears cart');
  const lifecycle = events(user);
  const capture = lifecycle.find(event => event.phase === 'captured');
  eq(capture.amount, { currencyCode: 'USD', units: '293', nanos: 125000000 }, 'charge includes subtotal + shipping, with nanos carry');
  ok(isUuid(capture.transactionId), 'payment transaction UUID');
  eq(lifecycle.filter(e => ['GetQuote', 'Charge', 'ShipOrder', 'EmptyCart'].includes(e.method)).map(e => `${e.method}:${e.phase || 'called'}`),
    ['GetQuote:called', 'Charge:received', 'Charge:captured', 'ShipOrder:received', 'ShipOrder:dispatched', 'EmptyCart:called'], 'downstream actions follow payment acceptance');
  eq(lifecycle.filter(e => e.phase === 'committed').length, 1, 'one committed receipt');
  scenarios.push({ name: user, outcome: 'committed', chargedUsd: '293.125' });
  const failures = [
    { name: 'invalid-card', request: { creditCard: card('4111111111111112') }, code: grpc.status.INVALID_ARGUMENT, charged: false, paymentCalls: 1, shippingCalls: 0 },
    { name: 'unsupported-card', request: { creditCard: card('378282246310005') }, code: grpc.status.INVALID_ARGUMENT, charged: false, paymentCalls: 1, shippingCalls: 0 },
    { name: 'expired-card', request: { creditCard: card(undefined, 2020) }, code: grpc.status.INVALID_ARGUMENT, charged: false, paymentCalls: 1, shippingCalls: 0 },
    { name: 'quote-rejected', request: { address: { ...address, zipCode: '' } }, code: grpc.status.INVALID_ARGUMENT, charged: false, paymentCalls: 0, shippingCalls: 0 },
    { name: 'gateway-unavailable', fault: 'payment-unavailable', code: grpc.status.UNAVAILABLE, charged: false, paymentCalls: 1, shippingCalls: 0 },
    { name: 'payment-deadline', fault: 'payment-delay', code: grpc.status.DEADLINE_EXCEEDED, charged: false, paymentCalls: 1, shippingCalls: 0 },
    { name: 'carrier-after-payment', fault: 'shipping-unavailable', code: grpc.status.UNAVAILABLE, charged: true, paymentCalls: 1, shippingCalls: 1 },
  ];
  for (const fixture of failures) {
    await seed(fixture.name, [{ productId: 'star-map', quantity: 1 }]);
    await assert.rejects(place(fixture.name, fixture.request, fixture.fault), error => error.code === fixture.code); assertions++;
    eq((await rpc(cart, 'getCart', { userId: fixture.name })).items, [{ productId: 'star-map', quantity: 1 }], 'failure preserves cart');
    const history = events(fixture.name);
    eq(history.filter(e => e.service === 'payment' && e.phase === 'received').length, fixture.paymentCalls, 'payment downstream call count');
    eq(history.filter(e => e.phase === 'captured').length, Number(fixture.charged), 'capture count');
    eq(history.filter(e => e.method === 'ShipOrder' && e.phase === 'received').length, fixture.shippingCalls, 'shipping downstream call count');
    eq(history.filter(e => e.phase === 'committed' || e.method === 'EmptyCart').length, 0, 'failed order cannot commit or clear cart');
    scenarios.push({ name: fixture.name, outcome: 'stopped', grpcCode: fixture.code, paymentCaptured: fixture.charged });
  }
  // Successful second card type + country/quantity change prevent one canned response from passing.
  await seed('mastercard-canada', [{ productId: 'star-map', quantity: 4 }]);
  const second = await place('mastercard-canada', { creditCard: card('5555555555554444'), address: { ...address, country: 'CA' } });
  eq(second.order.shippingCost, { currencyCode: 'USD', units: '12', nanos: 0 }, 'Canadian quote');
  eq(events('mastercard-canada').find(e => e.phase === 'captured').amount,
    { currencyCode: 'USD', units: '46', nanos: 500000000 }, 'different cart computes a different payment');
  scenarios.push({ name: 'mastercard-canada', outcome: 'committed', chargedUsd: '46.5' });
  await assert.rejects(place('empty-cart'), e => e.code === grpc.status.FAILED_PRECONDITION); assertions++;
  eq(events('empty-cart').filter(e => e.service === 'payment' || e.service === 'shipping').length, 0, 'empty cart stops before quote/payment');
  scenarios.push({ name: 'empty-cart', outcome: 'stopped', grpcCode: grpc.status.FAILED_PRECONDITION });
  // Added demo constraint, explicitly outside upstream payment validation.
  await assert.rejects(rpc(payment, 'charge', { creditCard: card(), amount: { currencyCode: 'USD', units: '-1', nanos: 0 } }, metadata('negative-amount')),
    e => e.code === grpc.status.INVALID_ARGUMENT); assertions++;
  eq(events('negative-amount').filter(e => e.phase === 'captured').length, 0, 'invalid amount cannot capture');
  scenarios.push({ name: 'negative-amount', outcome: 'stopped', grpcCode: grpc.status.INVALID_ARGUMENT });
  const evidence = { demo: 'astronomy-checkout', status: 'passed', assertions, scenarios,
    protocol: 'gRPC / HTTP2 using pinned oteldemo protobuf', serverProcesses: 4, upstreamOracle,
    implementation: candidate.endsWith('/reference/payment.mjs') ? 'supplied reference adapter' : 'candidate payment replacement' };
  mkdirSync(join(root, 'evidence'), { recursive: true });
  writeFileSync(join(root, 'evidence/latest.json'), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  clients.forEach(c => c.close());
  const exited = children.map(child => new Promise(resolve => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', resolve); child.kill('SIGTERM');
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 1500); timer.unref();
  }));
  await Promise.all(exited);
  rmSync(temporary, { recursive: true, force: true });
}
