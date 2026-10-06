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
