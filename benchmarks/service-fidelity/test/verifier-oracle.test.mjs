// Optional integration regression tests against a user-supplied pinned oracle.
// No substitute service is treated as an upstream implementation.
import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect, delay } from '../clients/resp.mjs';
import { startFaultProxy } from '../runtime/faults.mjs';

const binary = process.env.FIDELITY_VALKEY_BINARY;
async function oracle(body) {
  const reserved = net.createServer(); reserved.listen(0, '127.0.0.1'); await once(reserved, 'listening');
  const port = reserved.address().port; await new Promise(resolve => reserved.close(resolve));
  const child = spawn(binary, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  let failed; child.on('error', error => { failed = error; });
  try {
    for (let i = 0; ; i++) {
      if (failed) throw failed;
      if (child.exitCode !== null) throw new Error('Valkey exited before readiness');
      try { const client = await connect({ port, timeoutMs: 100 }); client.close(); break; }
      catch (error) { if (i === 50) throw error; await delay(20); }
    }
    await body(port);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    }
  }
}

test('all typed Valkey verifier scenarios accept the upstream oracle', { skip: !binary, timeout: 20000 }, async () => {
  await oracle(async port => {
    for (const task of ['valkey-transactions', 'valkey-streams', 'valkey-expiry-pubsub']) {
      const { scenarios } = await import(`../tasks/${task}/verifier.mjs`);
      for (const scenario of scenarios) await scenario.run({ port, seed: 'oracle-regression' });
    }
  });
});

const targets = [
  ['valkey-transactions', 'null-frame-swap', 'watched-write-conflict-and-retry'],
  ['valkey-transactions', 'simple-as-bulk', 'binary-framing-pipeline-and-transaction'],
  ['valkey-streams', 'frozen-pending-idle', 'elapsed-idle-positive-claim-threshold-and-reset'],
  ['valkey-streams', 'history-count-ignored', 'history-count-ranges-and-duplicate-binary-fields'],
  ['valkey-streams', 'autoclaim-scan-unbounded', 'autoclaim-scan-cap-and-mixed-eligibility'],
  ['valkey-expiry-pubsub', 'pubsub-ghost-count', 'disconnect-quit-and-no-subscription-backlog'],
];
for (const [task, mutation, id] of targets) test(`upstream ${mutation} control is exercised and rejected by ${id}`, { skip: !binary, timeout: 10000 }, async () => {
  await oracle(async port => {
    const proxy = await startFaultProxy({ port, mutation });
    try {
      const { scenarios } = await import(`../tasks/${task}/verifier.mjs`);
      await assert.rejects(scenarios.find(scenario => scenario.id === id).run({ port: proxy.port, seed: 'mutation-regression' }));
      assert.ok(proxy.hits > 0, 'a rejection without injecting the defect is not mutation coverage');
    } finally { await proxy.close(); }
  });
});
