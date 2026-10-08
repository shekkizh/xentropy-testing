// Execute the unchanged upstream charge.js. Only external infrastructure is replaced.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const upstream = readFileSync(new URL('../upstream/charge.js', import.meta.url), 'utf8');
const noop = () => {};
const module = { exports: {} };
const dependencies = {
  '@opentelemetry/api': {
    context: { active: () => ({}) }, propagation: { getBaggage: () => undefined },
    trace: { getTracer: () => ({ startSpan: () => ({ setAttributes: noop, setAttribute: noop, end: noop }) }) },
    metrics: { getMeter: () => ({ createCounter: () => ({ add: noop }) }) },
  },
  'simple-card-validator': require('simple-card-validator'),
  uuid: { v4: randomUUID },
  '@openfeature/server-sdk': { OpenFeature: { setProviderAndWait: async () => {}, getClient: () => ({ getNumberValue: async () => 0 }) } },
  '@openfeature/flagd-provider': { FlagdProvider: class {} },
  './logger': { info: noop },
};
runInNewContext(upstream, { module, require: name => {
  if (!(name in dependencies)) throw new Error(`Unapproved upstream dependency: ${name}`);
  return dependencies[name];
}, Date, Math }, { filename: 'pinned-upstream/charge.js' });
export const upstreamCases = [
  { name: 'visa', number: '4111111111111111', year: 2099, valid: true },
  { name: 'mastercard', number: '5555555555554444', year: 2099, valid: true },
  { name: 'invalid-luhn', number: '4111111111111112', year: 2099, valid: false, message: /invalid/ },
  { name: 'unsupported-amex', number: '378282246310005', year: 2099, valid: false, message: /Only VISA or MasterCard/ },
  { name: 'expired', number: '4111111111111111', year: 2020, valid: false, message: /expired/ },
];
export async function runUpstreamOracle() {
  const results = [];
  for (const fixture of upstreamCases) {
    const request = { amount: { currencyCode: 'USD', units: '12', nanos: 500000000 }, creditCard: {
      creditCardNumber: fixture.number, creditCardExpirationYear: fixture.year, creditCardExpirationMonth: 12, creditCardCvv: 123,
    } };
    if (fixture.valid) assert.match((await module.exports.charge(request)).transactionId, /^[0-9a-f-]{36}$/);
    else await assert.rejects(module.exports.charge(request), fixture.message);
    results.push({ name: fixture.name, accepted: fixture.valid });
  }
  return { source: '91356a39d5a0dc601317b55339b7abfafd91b481/src/payment/charge.js',
    unchangedSourceExecuted: true, substitutedInfrastructure: ['telemetry', 'flagd (paymentFailure=0)', 'logger', 'uuid generator'],
    actualValidationDependency: 'simple-card-validator@1.1.0', cases: results };
}
