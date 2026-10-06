import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceStore, credentialHash } from '../src/service/store.js';

test('generic store rejects old ledgers without migrating or changing them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-old-ledger-'));
  const file = join(directory, 'service.json');
  const original = JSON.stringify({ version: 1, accounts: [{ components: {} }], calls: [] });
  try {
    await writeFile(file, original);
    await assert.rejects(ServiceStore.open(directory), /new data directory/);
    assert.equal(await readFile(file, 'utf8'), original);
    await assert.rejects(readFile(join(directory, 'service.lock')), { code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('accounts persist only hashed credentials, rotate keys, and serialize mutations under an exclusive lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-generic-ledger-'));
  const store = await ServiceStore.open(directory);
  try {
    await assert.rejects(ServiceStore.open(directory), /locked/);
    const [first, second] = await Promise.all([store.createAccount('first-team', 'free'), store.createAccount('second-team', 'free')]);
    await assert.rejects(store.createAccount('first-team', 'free'), /already exists/);
    const replacement = await store.rotateCredential(first.id);
    assert.notEqual(replacement.token, first.token);
    const data = store.snapshot();
    assert.equal(data.accounts.length, 2);
    assert.equal(data.accounts[0].credentialHash, credentialHash(replacement.token));
    assert.deepEqual(data.accounts[0].workspaces, {});
    const disk = await readFile(join(directory, 'service.json'), 'utf8');
    for (const secret of [first.token, second.token, replacement.token]) assert.equal(disk.includes(secret), false);
    await store.close();
    const reopened = await ServiceStore.open(directory);
    try { assert.deepEqual(reopened.snapshot(), data); } finally { await reopened.close(); }
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('v2 native workspace ledgers migrate without erasing evidence and conservatively exhaust unpriced periods', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-credit-migration-'));
  const file = join(directory, 'service.json');
  const workspace = { record: { id: 'workspace-one', name: 'Native workflow', state: 'running', instructions: 'Keep the original interface.', command: ['sh', 'run.sh'], output: 'Existing output' },
    spec: { name: 'Native workflow', instructions: 'Keep the original interface.', command: ['sh', 'run.sh'], files: [{ path: 'request.cbor', content: 'AQID', encoding: 'base64' }] } };
  const ledger = { version: 2, accounts: [{ id: 'account-one', name: 'first-team', credentialHash: credentialHash('legacy-token'), plan: 'free', createdAt: '2026-10-01T00:00:00Z', workspaces: { 'workspace-one': workspace } }],
    calls: [{ id: 'legacy-call', accountId: 'account-one', key: 'legacy-request', fingerprint: 'legacy-fingerprint', workspaceId: 'workspace-one', operation: 'run', startedAt: '2026-10-05T00:00:00Z', state: 'running' }] };
  try {
    await writeFile(file, JSON.stringify(ledger));
    const store = await ServiceStore.open(directory);
    const data = store.snapshot();
    assert.equal(data.version, 3);
    assert.deepEqual(data.accounts[0].workspaces['workspace-one'].spec, workspace.spec);
    assert.equal(data.accounts[0].workspaces['workspace-one'].record.output, 'Existing output');
    assert.equal(data.accounts[0].workspaces['workspace-one'].record.state, 'failed');
    assert.deepEqual(data.accounts[0].legacyCreditPeriods, ['2026-10']);
    assert.equal(data.calls[0].state, 'indeterminate'); assert.equal(data.calls[0].charge, null);
    assert.equal(data.calls[0].key, 'legacy-request'); assert.equal(data.calls[0].fingerprint, 'legacy-fingerprint');
    const { creditBalance } = await import('../src/service/store.js');
    assert.equal(creditBalance(data, data.accounts[0], '2026-10').remainingMicroUsd, 0);
    assert.equal(creditBalance(data, data.accounts[0], '2026-10').migration, 'legacy-unpriced-period-exhausted');
    assert.equal(creditBalance(data, data.accounts[0], '2026-11').remainingMicroUsd, 5_000_000);
    await store.close();
    const reopened = await ServiceStore.open(directory);
    try { assert.deepEqual(reopened.snapshot(), data); } finally { await reopened.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('credit-ledger validation rejects corrupt charges without changing evidence or retaining a lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-credit-invalid-'));
  const file = join(directory, 'service.json');
  const account = { id: 'account-one', name: 'first-team', credentialHash: credentialHash('token'), plan: 'free', createdAt: '2026-10-01T00:00:00Z', workspaces: {} };
  const call = { id: 'call-one', accountId: account.id, key: 'request-one', fingerprint: 'fingerprint', workspaceId: 'workspace-one', operation: 'run', startedAt: '2026-10-05T00:00:00Z', state: 'completed' };
  try {
    for (const charge of [undefined, null, { amountMicroUsd: -1, rateVersion: 'a'.repeat(64), period: '2026-10' }, { amountMicroUsd: 5_000_001, rateVersion: 'a'.repeat(64), period: '2026-10' }, { amountMicroUsd: 1, rateVersion: 'a'.repeat(64), period: '2026-11' }]) {
      const original = JSON.stringify({ version: 3, accounts: [account], calls: [{ ...call, charge }] });
      await writeFile(file, original);
      await assert.rejects(ServiceStore.open(directory), /credit|Unpriced/);
      assert.equal(await readFile(file, 'utf8'), original);
      await assert.rejects(readFile(join(directory, 'service.lock')), { code: 'ENOENT' });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
