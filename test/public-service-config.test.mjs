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

test('one explicit platform endpoint is used without a runtime mode or implicit fallback', () => {
  const legacy = {NEXT_PUBLIC_XENTROPY_RUNTIME_MODE: 'local', NEXT_PUBLIC_XENTROPY_LOCAL_SERVICE_ORIGIN: 'http://localhost:4318'};
  assert.deepEqual(publicServiceConfig(legacy), {publishableKey: '', serviceOrigin: ''});
  assert.equal(publicServiceConfig({...legacy, NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: 'https://platform.example.test'}).serviceOrigin, 'https://platform.example.test');
  assert.equal(publicServiceConfig({NODE_ENV: 'development'}).serviceOrigin, '');
});
test('production and unspecified environments require a non-loopback HTTPS platform endpoint', () => {
  const loopbackOrigins = ['http://127.0.0.1:4318', 'https://localhost:4318', 'https://[::1]:4318', 'https://127.0.0.2:4318', 'https://localhost.:4318', 'https://test.localhost:4318'];
  for (const environment of [{}, {NODE_ENV: 'production'}, {VERCEL_ENV: 'production'}, {VERCEL_ENV: 'production', NODE_ENV: 'test'}, {VERCEL_ENV: 'preview'}]) {
    for (const origin of loopbackOrigins) assert.throws(() => publicServiceConfig({...environment, NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: origin}));
    assert.equal(publicServiceConfig({...environment, NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: 'https://platform.example.test'}).serviceOrigin, 'https://platform.example.test');
  }
});
test('operator development permits only explicitly configured loopback HTTP endpoints', () => {
  for (const environment of [{NODE_ENV: 'development'}, {NODE_ENV: 'test'}, {VERCEL_ENV: 'development'}]) {
    for (const origin of ['http://127.0.0.1:14319', 'http://localhost:14319', 'http://[::1]:14319', 'https://localhost:14319']) {
      assert.equal(publicServiceConfig({...environment, NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: origin}).serviceOrigin, origin);
    }
    for (const origin of ['http://platform.example.test', 'http://localhost:14319/path', 'http://name:password@localhost:14319', 'http://localhost:14319?token=x', 'file:///']) assert.throws(() => publicServiceConfig({...environment, NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN: origin}));
  }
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
