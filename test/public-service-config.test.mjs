import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {publicServiceConfig, configureServiceHtml} from '../scripts/public-service-config.mjs';
const key = `pk_test_${Buffer.from('accounts.example.test$').toString('base64')}`;
test('public build config includes only the publishable key and explicitly configured origin', () => {
  const html = readFileSync(new URL('../web/services.html', import.meta.url), 'utf8');
  const result = configureServiceHtml(html, {NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: key, NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: 'https://runtime.example.test', CLERK_SECRET_KEY: 'do-not-publish', AI_GATEWAY_API_KEY: 'gateway-do-not-publish'});
  assert.ok(result.includes(key)); assert.ok(result.includes('https://runtime.example.test')); assert.ok(!result.includes('do-not-publish'));
  assert.deepEqual(publicServiceConfig({}), {publishableKey: '', serviceOrigin: ''});
  assert.deepEqual(publicServiceConfig({VITE_CLERK_PUBLISHABLE_KEY: key}), {publishableKey: key, serviceOrigin: ''});
});
test('public config rejects malformed keys and origins before build publication', () => {
  for (const publishableKey of ['sk_test_never-public', 'pk_test_bad', `pk_test_${Buffer.from('accounts.example.test').toString('base64')}`, `pk_test_${Buffer.from('accounts.example.test/evil$').toString('base64')}`]) assert.throws(() => publicServiceConfig({NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: publishableKey}));
  for (const origin of ['http://remote.example', 'https://name:password@runtime.example', 'https://runtime.example/path', 'https://runtime.example?token=x']) assert.throws(() => publicServiceConfig({NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: origin}));
});
