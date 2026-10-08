import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, RespError, delay } from './lib/resp.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] ?? 'simulator';
assert(['simulator', 'candidate', 'valkey'].includes(mode), 'Mode must be simulator, candidate, or valkey');
const temporary = await mkdtemp(path.join(os.tmpdir(), 'order-fulfillment-'));
const state = path.join(temporary, 'broker');
await mkdir(state);
const dbPath = path.join(temporary, 'application.sqlite');
const stream = 'fulfillment:orders', group = 'fulfillment';
const events = [], assertions = [], children = new Set();
const startedAt = new Date().toISOString();
let broker, client;
const ledger = new DatabaseSync(dbPath);
ledger.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
  CREATE TABLE inventory(sku TEXT PRIMARY KEY,available INTEGER NOT NULL CHECK(available>=0));
  CREATE TABLE orders(id TEXT PRIMARY KEY,sku TEXT NOT NULL,quantity INTEGER NOT NULL,status TEXT NOT NULL);
  CREATE TABLE receipts(order_id TEXT PRIMARY KEY,sku TEXT NOT NULL,quantity INTEGER NOT NULL);
  INSERT INTO inventory VALUES ('robot-kit',100);`);
const port = await freePort();
function check(name, body) {
  try { body(); assertions.push({ name, status: 'passed' }); }
  catch (error) { assertions.push({ name, status: 'failed' }); throw error; }
}
function child(command, args) {
  const process = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  process.errors = '';
  process.stderr.on('data', data => process.errors += data);
  process.stdout.on('data', () => {});
  children.add(process);
  process.on('exit', () => children.delete(process));
  process.on('error', error => { process.spawnFailure = error; process.errors += error.message; children.delete(process); });
  return process;
}
async function stop(process) {
  if (process.spawnFailure || process.exitCode !== null || process.signalCode !== null) return;
  const stopped = once(process, 'exit'); process.kill('SIGKILL'); await stopped;
}
async function startBroker() {
  if (mode === 'valkey') {
    const binary = process.env.VALKEY_SERVER ?? 'valkey-server';
    broker = child(binary, ['--bind', '127.0.0.1', '--port', String(port), '--dir', state,
      '--appendonly', 'yes', '--appendfsync', 'always', '--save', '', '--protected-mode', 'yes']);
  } else {
    broker = child(process.execPath, ['--disable-warning=ExperimentalWarning', mode === 'candidate' ? 'dependency.mjs' : 'reference.mjs', '--host', '127.0.0.1', '--port', String(port), '--state-dir', state]);
  }
  await eventually(async () => {
    if (broker.spawnFailure || broker.exitCode !== null) throw new Error(`Dependency failed to start: ${broker.errors}`);
    const connection = await connect({ port, timeoutMs: 200 });
    try { assert.equal(await connection.call('PING'), 'PONG'); } finally { connection.close(); }
  }, 6000);
  client = await connect({ port });
}
async function call(...args) {
  const result = await client.call(...args);
  if (result instanceof RespError) throw result;
  return result;
}
async function publish(orderId, quantity = 2) {
  ledger.prepare("INSERT OR IGNORE INTO orders VALUES (?, 'robot-kit', ?, 'placed')").run(orderId, quantity);
  return call('XADD', stream, '*', 'job', JSON.stringify({ orderId, sku: 'robot-kit', quantity }));
}
async function worker(name, workerMode = 'drain', crash = false) {
  const process = child(globalThis.process.execPath, ['--disable-warning=ExperimentalWarning', 'worker.mjs', '127.0.0.1', String(port), dbPath, name, workerMode]);
  let paused;
  const pause = new Promise(resolve => paused = resolve);
  process.on('message', message => { events.push(message); if (message.event === 'pause') paused(message); });
  const exit = once(process, 'exit');
  if (crash) {
    const event = await bounded(Promise.race([pause, exit.then(() => { throw new Error(`Worker exited before failure boundary: ${process.errors}`); })]), 6000);
    await stop(process); await exit;
    return event;
  }
  const [code] = await bounded(exit, 10000);
  assert.equal(code, 0, process.errors);
}
async function pending() { return call('XPENDING', stream, group, '-', '+', '100'); }
try {
  await startBroker();
  check('native TCP dependency is a separate process', () => assert(broker.pid !== process.pid));
  const fragmented = await client.fragmented(['PING']);
  check('RESP parser accepts fragmented native frames', () => assert.equal(fragmented, 'PONG'));
  const pipeline = await client.pipeline([['PING'], ['PING']]);
  check('RESP pipeline preserves response order', () => assert.deepEqual(pipeline, ['PONG', 'PONG']));
  assert.equal(await call('XGROUP', 'CREATE', stream, group, '0', 'MKSTREAM'), 'OK');
  const duplicateGroup = await client.command('XGROUP', 'CREATE', stream, group, '0', 'MKSTREAM');
  check('duplicate group returns RESP BUSYGROUP error', () => assert(duplicateGroup instanceof RespError && duplicateGroup.message.startsWith('BUSYGROUP')));
  await publish('order-before', 3);
  const before = await worker('failed-before', 'crash-before-commit', true);
  check('SIGKILL before commit leaves stock and receipt untouched', () => {
    assert.equal(ledger.prepare('SELECT available FROM inventory').get().available, 100);
    assert.equal(ledger.prepare('SELECT count(*) AS n FROM receipts').get().n, 0);
  });
  let pel = await pending();
  check('unacknowledged delivery enters PEL with owner and count', () => { assert.equal(pel.length, 1); assert.equal(pel[0][1], 'failed-before'); assert.equal(pel[0][3], 1); });
  const early = await call('XCLAIM', stream, group, 'too-early', '60000', before.id);
  check('positive idle threshold prevents premature recovery', () => assert.deepEqual(early, []));
  await delay(80);
  const claimed = await call('XCLAIM', stream, group, 'recovery-probe', '50', before.id);
  pel = await pending();
  check('eligible XCLAIM transfers ownership and increments delivery count', () => { assert.equal(claimed.length, 1); assert.equal(pel[0][1], 'recovery-probe'); assert.equal(pel[0][3], 2); });
  await delay(80);
  await worker('recovered-before', 'recover');
  check('redelivery after precommit crash fulfills once', () => { assert.equal(ledger.prepare('SELECT available FROM inventory').get().available, 97); assert.equal(ledger.prepare('SELECT count(*) AS n FROM receipts').get().n, 1); });
  const pendingAfterRecovery = await pending();
  check('precommit recovery ACK removes its pending entry', () => assert.deepEqual(pendingAfterRecovery, []));
  await publish('order-after', 5);
  const after = await worker('failed-after', 'crash-after-commit', true);
  check('SIGKILL after commit preserves durable application effect before ACK', () => { assert.equal(ledger.prepare('SELECT available FROM inventory').get().available, 92); assert.equal(ledger.prepare('SELECT count(*) AS n FROM receipts').get().n, 2); });
  assert.equal((await pending()).length, 1);
  client.close();
  await stop(broker); // Hard failure; reopen exactly the same durable directory.
  await startBroker();
  pel = await pending();
  check('broker SIGKILL/restart preserves stream and PEL ownership', () => { assert.equal(pel.length, 1); assert.equal(pel[0][0], after.id); assert.equal(pel[0][1], 'failed-after'); });
  const restartGroup = await client.command('XGROUP', 'CREATE', stream, group, '0', 'MKSTREAM');
  check('broker restart preserves consumer group', () => assert(restartGroup instanceof RespError && restartGroup.message.startsWith('BUSYGROUP')));
  await delay(80); await worker('recovered-after', 'recover');
  check('application dedup handles redelivery after commit without second debit', () => { assert.equal(ledger.prepare('SELECT available FROM inventory').get().available, 92); assert.equal(ledger.prepare('SELECT count(*) AS n FROM receipts').get().n, 2); assert(events.some(e => e.event === 'duplicate' && e.orderId === 'order-after')); });
  for (let n = 1; n <= 12; n++) await publish(`order-${n}`, 2);
  await publish('order-after', 5);
  await publish('order-4', 2);
  await publish('order-4', 2);
  await Promise.all([worker('warehouse-a'), worker('warehouse-b')]);
  check('two independent worker processes complete 14 unique orders', () => { assert.equal(ledger.prepare("SELECT count(*) AS n FROM orders WHERE status='fulfilled'").get().n, 14); assert.equal(ledger.prepare('SELECT count(*) AS n FROM receipts').get().n, 14); });
  check('application transaction prevents duplicate inventory debit', () => assert.equal(ledger.prepare('SELECT available FROM inventory').get().available, 68));
  check('application dedup detects three intentionally duplicated jobs', () => assert.equal(events.filter(e => e.event === 'duplicate').length, 4));
  check('all delivered jobs are acknowledged after recovery', () => assert.equal(events.filter(e => e.event === 'acked').length, 17));
  check('two crashed deliveries are redelivered over native TCP', () => assert.equal(events.filter(e => e.event === 'received').length, 19));
  const retained = await call('XLEN', stream);
  check('broker stream retains 17 jobs', () => assert.equal(retained, 17));
  pel = await pending();
  check('PEL drains after recovery and duplicate processing', () => assert.deepEqual(pel, []));
  const reack = await call('XACK', stream, group, after.id);
  check('XACK is idempotent and returns zero when already acknowledged', () => assert.equal(reack, 0));
  client.close(); await stop(broker); await startBroker();
  const pendingAfterRestart = await pending();
  check('acknowledgments survive a second dependency SIGKILL/restart', () => assert.deepEqual(pendingAfterRestart, []));
  const deliveriesBefore = events.filter(e => e.event === 'received').length;
  await worker('post-restart');
  check('durable group cursor prevents replay of acknowledged jobs after restart', () => assert.equal(events.filter(e => e.event === 'received').length, deliveriesBefore));
  const [wireHash] = await Promise.all([readFile(path.join(root, 'lib/resp.mjs')).then(bytes => createHash('sha256').update(bytes).digest('hex'))]);
  const report = {
    schemaVersion: 1, demo: 'order-fulfillment', mode, status: 'passed', startedAt, finishedAt: new Date().toISOString(),
    runtime: { node: process.version, dependency: mode === 'valkey' ? 'external Valkey binary; see accompanying version evidence' : 'Node.js bounded RESP2 simulator', docker: false },
    transport: 'native RESP2 over localhost TCP', clientSha256: wireHash,
    assertions, summary: { assertions: assertions.length, uniqueOrders: 14, retainedJobs: 17, workerDeliveries: 19, duplicateApplicationsPrevented: 4, inventoryRemaining: 68, pending: 0 },
    failures: ['worker SIGKILL before transaction', 'worker SIGKILL after durable commit before ACK', 'dependency SIGKILL with pending delivery'],
    limits: ['Single stream workload; no blocking reads, expiry, trim, replication, cluster, AUTH or TLS', 'Application SQLite dedup covers the inventory and receipt transaction; external shipping/payment effects need their own durable idempotency boundary', 'No claim of broker exactly-once delivery or full Valkey equivalence'], events,
  };
  if (process.env.DEMO_REPORT) await writeFile(process.env.DEMO_REPORT, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  const report = { schemaVersion: 1, demo: 'order-fulfillment', mode, status: 'failed', startedAt, error: error.stack, assertions, events };
  if (process.env.DEMO_REPORT) await writeFile(process.env.DEMO_REPORT, JSON.stringify(report, null, 2) + '\n');
  console.error(JSON.stringify(report, null, 2)); process.exitCode = 1;
} finally {
  client?.close();
  await Promise.all([...children].map(stop));
  ledger.close(); await rm(temporary, { recursive: true, force: true });
}
async function freePort() {
  const server = net.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
async function eventually(body, timeout) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) { try { return await body(); } catch (error) { last = error; await delay(40); } }
  throw last;
}
async function bounded(promise, ms) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => timer = setTimeout(() => reject(new Error('Process deadline exceeded')), ms))]); }
  finally { clearTimeout(timer); }
}
