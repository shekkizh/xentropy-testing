import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateCheckout } from '../frontend/demo/checkout.js';

test('demo confirms supported orders with the selected shipping price and fresh stock each run', () => {
  const standard = simulateCheckout('ready', 2, 'standard');
  const express = simulateCheckout('ready', 3, 'express');
  assert.equal(standard.success, true);
  assert.equal(standard.total, 54);
  assert.equal(standard.remaining, 10);
  assert.equal(express.total, 84);
  assert.equal(express.remaining, 9);
  assert.equal(simulateCheckout('ready', 2, 'standard').remaining, 10, 'Repeated runs reset the example inventory.');
});

test('demo failures short circuit without creating an order or reserving inventory', () => {
  for (const scenario of ['shortage', 'outage'] as const) {
    const result = simulateCheckout(scenario, scenario === 'shortage' ? 5 : 2, 'standard');
    assert.equal(result.success, false);
    assert.equal(result.remaining, result.available);
    assert.equal(result.steps.at(-1)?.status, 'skipped');
    assert.equal(result.steps.at(-1)?.response.orderCreated, false);
    assert.equal(result.steps.find(step => step.status === 'failed')?.code, scenario === 'shortage' ? 409 : 503);
  }
  const corrected = simulateCheckout('shortage', 1, 'standard');
  assert.equal(corrected.success, true, 'Inputs can recover a low-inventory case.');
  assert.equal(corrected.remaining, 1);
  assert.equal(corrected.total, 30);
});
