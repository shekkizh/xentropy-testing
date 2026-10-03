import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { issueAgentToken, verifyAgentToken } from '../src/hosting/access.js';
import handler from '../api/hosted.js';
test('hosted agent credentials cannot be forged and expire', () => {
  const secret = 'test-secret'.repeat(4);
  const identity = { id: 'agent', name: 'tester', expires: Date.now() + 10000 };
  const token = issueAgentToken(identity, secret);
  assert.deepEqual(verifyAgentToken(token, secret), identity);
  assert.equal(verifyAgentToken(token + 'tampered', secret), undefined);
  assert.equal(verifyAgentToken(token, 'wrong-key'), undefined);
  assert.equal(verifyAgentToken(issueAgentToken({ ...identity, expires: 0 }, secret), secret), undefined);
});
test('hosted discovery does not claim execution without explicit configuration', async () => {
  const saved = process.env.XENTROPY_HOSTED_SANDBOX;
  delete process.env.XENTROPY_HOSTED_SANDBOX;
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    const status = await (await fetch(`http://127.0.0.1:${port}/?route=capabilities`)).json();
    assert.equal(status.available, false);
    assert.equal(status.provider, 'codex-cli');
    assert.equal(status.modelSelection, 'user');
    assert.equal(status.billing, false);
    assert.equal((await fetch(`http://127.0.0.1:${port}/?route=run`, { method: 'POST', body: '{}' })).status, 503);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (saved === undefined) delete process.env.XENTROPY_HOSTED_SANDBOX; else process.env.XENTROPY_HOSTED_SANDBOX = saved;
  }
});
