// Deliberate protocol/state faults applied to a real upstream oracle.
// These are mutation controls, never reference implementations.
import { createServer, createConnection } from 'node:net';

function resp(buffer, at = 0) {
  const end = buffer.indexOf('\r\n', at); if (end < 0) return;
  const kind = String.fromCharCode(buffer[at]), line = buffer.toString('utf8', at + 1, end);
  let next = end + 2;
  if (kind === '*') {
    const n = Number(line); if (n === -1) return { next, value: null };
    const value = [];
    for (let i = 0; i < n; i++) { const item = resp(buffer, next); if (!item) return; value.push(item.value); next = item.next; }
    return { next, value };
  }
  if (kind === '$') {
    const n = Number(line); if (n === -1) return { next, value: null };
    if (buffer.length < next + n + 2) return;
    return { next: next + n + 2, value: buffer.toString('utf8', next, next + n) };
  }
  return { next, value: kind === ':' ? Number(line) : line };
}
function nats(buffer) {
  const end = buffer.indexOf('\r\n'); if (end < 0) return;
  const line = buffer.toString('utf8', 0, end), parts = line.split(' ');
  let next = end + 2;
  if (['PUB', 'HPUB', 'MSG', 'HMSG'].includes(parts[0])) {
    const length = Number(parts.at(-1)); if (!Number.isSafeInteger(length) || length < 0) throw new Error('Invalid NATS frame');
    if (buffer.length < next + length + 2) return;
    next += length + 2;
  }
  return { next, parts, bodyStart: end + 2 };
}
export const mutationFor = task => ({
  'valkey-transactions': 'exec-conflict-succeeds',
  'valkey-streams': 'duplicate-ack-succeeds',
  'valkey-expiry-pubsub': 'persist-loses-value',
  'nats-routing': 'duplicate-delivery',
  'nats-jetstream': 'nak-acknowledges'
})[task];

export async function startFaultProxy({ port, mutation }) {
  const sockets = new Set(); let hits = 0;
  const server = createServer(client => {
    const upstream = createConnection({ host: '127.0.0.1', port });
    sockets.add(client); sockets.add(upstream);
    for (const socket of [client, upstream]) {
      socket.on('error', () => { client.destroy(); upstream.destroy(); });
      socket.on('close', () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    const pending = []; let persisted = false;
    function pump(source, destination, direction) {
      let buffer = Buffer.alloc(0);
      source.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > 4 * 1024 * 1024) { source.destroy(); return; }
        try {
          for (;;) {
            const frame = mutation.startsWith('duplicate-delivery') || mutation === 'nak-acknowledges' ? nats(buffer) : resp(buffer);
            if (!frame) break;
            let bytes = buffer.subarray(0, frame.next); buffer = buffer.subarray(frame.next);
            if (frame.parts) {
              if (mutation === 'duplicate-delivery' && direction === 'reply' && frame.parts[0] === 'MSG') { bytes = Buffer.concat([bytes, bytes]); hits++; }
              if (mutation === 'nak-acknowledges' && direction === 'request' && frame.parts[0] === 'PUB' && frame.parts[1].startsWith('$JS.ACK.')
                && bytes.subarray(frame.bodyStart, -2).toString() === '-NAK') { bytes = Buffer.from(bytes); bytes.write('+ACK', frame.bodyStart); hits++; }
            } else if (direction === 'request') pending.push(String(frame.value[0]).toUpperCase());
            else {
              const command = pending.shift();
              if (mutation === 'exec-conflict-succeeds' && command === 'EXEC' && frame.value === null) { bytes = Buffer.from('*0\r\n'); hits++; }
              if (mutation === 'duplicate-ack-succeeds' && command === 'XACK' && frame.value === 0) { bytes = Buffer.from(':1\r\n'); hits++; }
              if (mutation === 'persist-loses-value') {
                if (command === 'PERSIST' && frame.value === 1) persisted = true;
                else if (command === 'GET' && persisted) { bytes = Buffer.from('$-1\r\n'); hits++; persisted = false; }
              }
            }
            destination.write(bytes);
          }
        } catch { client.destroy(); upstream.destroy(); }
      });
    }
    pump(client, upstream, 'request'); pump(upstream, client, 'reply');
  });
  await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
  return { port: server.address().port, get hits() { return hits; }, close: async () => {
    for (const socket of sockets) socket.destroy(); await new Promise(yes => server.close(yes));
  } };
}
