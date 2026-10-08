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

test('production is the default and never silently selects a local runtime', () => {
  const env = {NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: 'https://runtime.example.test', NEXT_PUBLIC_XENTROPY_LOCAL_SERVICE_ORIGIN: 'http://localhost:4318'};
  assert.equal(publicServiceConfig(env).serviceOrigin, 'https://runtime.example.test');
  assert.equal(publicServiceConfig({...env, NEXT_PUBLIC_XENTROPY_RUNTIME_MODE: 'production'}).serviceOrigin, 'https://runtime.example.test');
  for (const origin of ['http://127.0.0.1:4318', 'https://localhost:4318', 'https://[::1]:4318', 'https://127.0.0.2:4318', 'https://localhost.:4318', 'https://test.localhost:4318']) assert.throws(() => publicServiceConfig({NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: origin}));
  for (const mode of ['', 'staging', 'false']) assert.throws(() => publicServiceConfig({NEXT_PUBLIC_XENTROPY_RUNTIME_MODE: mode}));
});
test('explicit local mode selects only a loopback service and cannot ship to production', () => {
  const env = {NEXT_PUBLIC_XENTROPY_RUNTIME_MODE: 'local', NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: 'https://runtime.example.test'};
  assert.equal(publicServiceConfig(env).serviceOrigin, 'http://127.0.0.1:4318');
  assert.equal(publicServiceConfig({...env, NEXT_PUBLIC_XENTROPY_LOCAL_SERVICE_ORIGIN: 'http://localhost:14319'}).serviceOrigin, 'http://localhost:14319');
  for (const origin of ['', 'https://runtime.example.test']) assert.throws(() => publicServiceConfig({...env, NEXT_PUBLIC_XENTROPY_LOCAL_SERVICE_ORIGIN: origin}));
  assert.throws(() => publicServiceConfig({...env, VERCEL_ENV: 'production'}));
});
test('every services security policy permits both deployed Clerk script origins', () => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const policies = config.headers.filter(rule => rule.source.startsWith('/services/'));
  assert.equal(policies.length, 2);
  for (const rule of policies) {
    const csp = rule.headers.find(header => header.key === 'Content-Security-Policy').value;
    const scripts = csp.split(';').find(directive => directive.trim().startsWith('script-src ')).trim().split(/\s+/).slice(1);
    for (const host of ['https://clerk.xentropy.tech', 'https://related-flamingo-687.clerk.accounts.dev']) assert.ok(scripts.includes(host));
    assert.ok(!scripts.includes('https:'));
    assert.ok(!scripts.includes("'unsafe-inline'"));
  }
});
