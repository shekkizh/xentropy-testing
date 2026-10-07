import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { connect, nullBulk, nullArray, text, wireType } from '../clients/resp.mjs';
import { clients, assertReply } from '../clients/resp-contract.mjs';
import { startFaultProxy, mutationsFor, mutationFor } from '../runtime/faults.mjs';

async function fixture(bytes, body) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => { socket.write(bytes.subarray(0, 7)); setImmediate(() => socket.write(bytes.subarray(7))); });
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    await body(server.address().port);
  } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
}

test('RESP preserves distinct nested null frames, simple/bulk types, and arbitrary bulk bytes through partial reads', async () => {
  const payload = Buffer.from([0, 255, 13, 10, 0xc3]);
  await fixture(Buffer.concat([Buffer.from('*5\r\n$-1\r\n*-1\r\n+OK\r\n$2\r\nOK\r\n$5\r\n'), payload, Buffer.from('\r\n')]), async port => {
    const client = await connect({ port });
    try {
      const reply = await client.command('PING');
      assert.deepEqual(reply, [nullBulk, nullArray, 'OK', Buffer.from('OK'), payload]);
      assert.deepEqual(reply.map(wireType), ['null-bulk', 'null-array', 'simple', 'bulk', 'bulk']);
      assert.equal(text(reply)[0], nullBulk); assert.equal(text(reply)[1], nullArray);
    } finally { client.close(); }
  });
});

test('equal decoded strings and collapsed null values cannot satisfy different public RESP reply contracts', async () => {
  await fixture(Buffer.from('+stored-value\r\n'), async port => {
    await assert.rejects(clients({ port }, 1, client => client.call('GET', 'key')), /expected RESP bulk, received simple/);
  });
  await fixture(Buffer.from('$2\r\nOK\r\n'), async port => {
    await assert.rejects(clients({ port }, 1, client => client.call('SET', 'key', 'value')), /expected RESP simple, received bulk/);
  });
  assert.throws(() => assertReply(['GET', 'missing'], nullArray), /expected RESP bulk/);
  assert.throws(() => assertReply(['XREADGROUP', 'GROUP', 'g', 'c', 'STREAMS', 'key', '>'], nullBulk), /expected RESP array/);
  assert.throws(() => assertReply(['XPENDING', 'key', 'g'], [0, nullArray, nullArray, nullBulk]));
});

test('null-frame mutation reaches nested values and preserves adjacent binary payload bytes', async () => {
  const payload = Buffer.from([255, 0, 13, 10]);
  await fixture(Buffer.concat([Buffer.from('*3\r\n$-1\r\n*-1\r\n$4\r\n'), payload, Buffer.from('\r\n')]), async port => {
    const proxy = await startFaultProxy({ port, mutation: 'null-frame-swap' });
    const client = await connect({ port: proxy.port });
    try {
      assert.deepEqual(await client.command('GET', 'key'), [nullArray, nullBulk, payload]);
      assert.equal(proxy.hits, 2);
    } finally { client.close(); await proxy.close(); }
  });
});

test('type mutation is rejected at the verifier call boundary and mutation lists are independent copies', async () => {
  await fixture(Buffer.from('+OK\r\n'), async port => {
    const proxy = await startFaultProxy({ port, mutation: 'simple-as-bulk' });
    try {
      await assert.rejects(clients({ port: proxy.port }, 1, client => client.call('SET', 'key', 'value')), /expected RESP simple, received bulk/);
      assert.equal(proxy.hits, 1);
    } finally { await proxy.close(); }
  });
  const first = mutationsFor('valkey-streams'); first.length = 0;
  assert.ok(mutationsFor('valkey-streams').includes('frozen-pending-idle'));
  assert.equal(mutationFor('valkey-streams'), 'duplicate-ack-succeeds');
  for (const task of ['valkey-transactions', 'valkey-streams', 'valkey-expiry-pubsub', 'nats-routing', 'nats-jetstream']) {
    const controls = mutationsFor(task); assert.ok(controls.length >= 2); assert.equal(new Set(controls).size, controls.length);
  }
  await assert.rejects(startFaultProxy({ port: 1, mutation: 'unknown' }), /Unknown mutation/);
});

for (const frame of ['$2e0\r\nOK\r\n', '*1.0\r\n+OK\r\n', ':NaN\r\n']) {
  test(`nondecimal RESP numeric headers are rejected: ${JSON.stringify(frame)}`, async () => {
    await fixture(Buffer.from(frame), async port => {
      const client = await connect({ port });
      try { await assert.rejects(client.command('PING'), /Invalid (bulk length|array length|RESP integer)/); }
      finally { client.close(); }
    });
  });
}

test('ignored success reply cannot silently be an error while expected error paths remain explicit', async () => {
  await fixture(Buffer.from('-ERR deliberately wrong success reply\r\n'), async port => {
    await assert.rejects(clients({ port }, 1, async client => { await client.call('DEL', 'key'); }), /unexpected RESP error for DEL/);
  });
  await fixture(Buffer.from('-ERR expected invalid command\r\n'), async port => {
    await clients({ port }, 1, async client => { const error = await client.error('DISCARD'); assert.match(error.message, /^ERR/); });
  });
});
