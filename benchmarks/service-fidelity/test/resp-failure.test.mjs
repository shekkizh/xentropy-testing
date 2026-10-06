import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { connect } from '../clients/resp.mjs';

test('RESP early close during fragmented send is an ordinary scenario rejection', { timeout: 4000 }, async () => {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    // Models that assume one request per packet can reject the very first
    // incomplete fragment. The caller must receive a rejected operation.
    socket.once('data', () => socket.destroy());
  });
  let client;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    client = await connect({ host: '127.0.0.1', port: server.address().port });
    await assert.rejects(client.fragmented(['SET', 'partial-frame', 'payload'.repeat(20)]), /connection closed|ECONNRESET|EPIPE/i);
  } finally {
    client?.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});
