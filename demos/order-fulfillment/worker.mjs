import { DatabaseSync } from 'node:sqlite';
import { connect, RespError, nullArray } from './lib/resp.mjs';

const [host, portText, database, consumer, mode = 'drain'] = process.argv.slice(2);
const stream = 'fulfillment:orders', group = 'fulfillment';
const emit = data => { if (process.send) process.send(data); };
const ledger = new DatabaseSync(database);
ledger.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
const client = await connect({ host, port: Number(portText) });
async function call(...args) {
  const result = await client.call(...args);
  if (result instanceof RespError) throw result;
  return result;
}
function fulfill(job) {
  ledger.exec('BEGIN IMMEDIATE');
  try {
    const order = ledger.prepare('SELECT * FROM orders WHERE id=?').get(job.orderId);
    if (!order || order.sku !== job.sku || order.quantity !== job.quantity) throw new Error('Job does not match durable order');
    if (order.status === 'fulfilled') {
      ledger.exec('COMMIT');
      return 'duplicate';
    }
    const debit = ledger.prepare('UPDATE inventory SET available=available-? WHERE sku=? AND available>=?').run(job.quantity, job.sku, job.quantity);
    if (debit.changes !== 1) throw new Error('Insufficient stock');
    ledger.prepare('INSERT INTO receipts(order_id,sku,quantity) VALUES (?,?,?)').run(job.orderId, job.sku, job.quantity);
    ledger.prepare("UPDATE orders SET status='fulfilled' WHERE id=?").run(job.orderId);
    ledger.exec('COMMIT');
    return 'fulfilled';
  } catch (error) {
    ledger.exec('ROLLBACK');
    throw error;
  }
}
try {
  if (mode === 'recover') {
    const pending = await call('XPENDING', stream, group, '-', '+', '100');
    for (const [id] of pending) {
      const claimed = await call('XCLAIM', stream, group, consumer, '50', id);
      for (const entry of claimed) await processEntry(entry);
    }
  } else {
    for (;;) {
      const deliveries = await call('XREADGROUP', 'GROUP', group, consumer, 'COUNT', '1', 'STREAMS', stream, '>');
      if (deliveries === nullArray) break;
      for (const [, entries] of deliveries) for (const entry of entries) await processEntry(entry);
    }
  }
  emit({ event: 'done', consumer });
} finally {
  client.close(); ledger.close();
}
async function processEntry([id, fields]) {
  const jobIndex = fields.indexOf('job');
  if (jobIndex < 0) throw new Error('Missing job field');
  const job = JSON.parse(fields[jobIndex + 1]);
  emit({ event: 'received', consumer, id, orderId: job.orderId });
  if (mode === 'crash-before-commit') await pause('before-commit', id, job);
  const result = fulfill(job);
  emit({ event: result, consumer, id, orderId: job.orderId });
  if (mode === 'crash-after-commit') await pause('after-commit', id, job);
  const acked = await call('XACK', stream, group, id);
  if (acked !== 1) throw new Error(`Expected one pending ACK for ${id}, received ${acked}`);
  emit({ event: 'acked', consumer, id, orderId: job.orderId });
}
async function pause(boundary, id, job) {
  emit({ event: 'pause', boundary, id, orderId: job.orderId });
  await new Promise(() => {}); // Parent waits for this exact boundary, then sends SIGKILL.
}
