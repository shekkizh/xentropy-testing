// Deliberate protocol/state faults applied to a real upstream oracle.
// These are mutation controls, never reference implementations.
import { createServer, createConnection } from 'node:net';

function resp(buffer, at = 0) {
  const end = buffer.indexOf('\r\n', at); if (end < 0) return;
  const kind = String.fromCharCode(buffer[at]), line = buffer.toString('utf8', at + 1, end);
  let next = end + 2;
  if (kind === '*') {
    const n = Number(line); if (n === -1) return { kind, next, value: null, children: null };
    const children = [];
    for (let i = 0; i < n; i++) { const item = resp(buffer, next); if (!item) return; children.push(item); next = item.next; }
    return { kind, next, value: children.map(item => item.value), children };
  }
  if (kind === '$') {
    const n = Number(line); if (n === -1) return { kind, next, value: null };
    if (buffer.length < next + n + 2) return;
    return { kind, next: next + n + 2, value: Buffer.from(buffer.subarray(next, next + n)) };
  }
  return { kind, next, value: kind === ':' ? Number(line) : line };
}
function encodeResp(frame) {
  if (frame.kind === '*') return frame.children === null ? Buffer.from('*-1\r\n') : Buffer.concat([Buffer.from(`*${frame.children.length}\r\n`), ...frame.children.map(encodeResp)]);
  if (frame.kind === '$') return frame.value === null ? Buffer.from('$-1\r\n') : Buffer.concat([Buffer.from(`$${frame.value.length}\r\n`), frame.value, Buffer.from('\r\n')]);
  return Buffer.from(`${frame.kind}${frame.value}\r\n`);
}
function rewrite(frame, mutate) {
  mutate(frame);
  if (frame.children) { frame.children.forEach(child => rewrite(child, mutate)); frame.value = frame.children.map(child => child.value); }
  return encodeResp(frame);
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
const controls = {
  'valkey-transactions': ['exec-conflict-succeeds', 'null-frame-swap', 'simple-as-bulk'],
  'valkey-streams': ['duplicate-ack-succeeds', 'null-frame-swap', 'simple-as-bulk', 'frozen-pending-idle', 'history-count-ignored', 'autoclaim-scan-unbounded'],
  'valkey-expiry-pubsub': ['persist-loses-value', 'null-frame-swap', 'simple-as-bulk', 'pubsub-ghost-count'],
  'nats-routing': ['duplicate-delivery', 'drop-delivery'],
  'nats-jetstream': ['nak-acknowledges', 'ack-is-nak'],
};
export const mutationsFor = task => [...(controls[task] ?? [])];
export const mutationFor = task => mutationsFor(task)[0];

export async function startFaultProxy({ port, mutation }) {
  if (!Object.values(controls).flat().includes(mutation)) throw new Error(`Unknown mutation ${mutation}`);
  const sockets = new Set(); let hits = 0;
  const isNats = ['duplicate-delivery', 'drop-delivery', 'nak-acknowledges', 'ack-is-nak'].includes(mutation);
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
            const frame = isNats ? nats(buffer) : resp(buffer);
            if (!frame) break;
            let bytes = buffer.subarray(0, frame.next); buffer = buffer.subarray(frame.next);
            if (frame.parts) {
              if (direction === 'reply' && frame.parts[0] === 'MSG') {
                if (mutation === 'duplicate-delivery') { bytes = Buffer.concat([bytes, bytes]); hits++; }
                if (mutation === 'drop-delivery') { bytes = Buffer.alloc(0); hits++; }
              }
              if (direction === 'request' && frame.parts[0] === 'PUB' && frame.parts[1].startsWith('$JS.ACK.')) {
                const value = bytes.subarray(frame.bodyStart, -2).toString();
                if (mutation === 'nak-acknowledges' && value === '-NAK') { bytes = Buffer.from(bytes); bytes.write('+ACK', frame.bodyStart); hits++; }
                if (mutation === 'ack-is-nak' && value === '+ACK') { bytes = Buffer.from(bytes); bytes.write('-NAK', frame.bodyStart); hits++; }
              }
            } else if (direction === 'request') {
              const args = frame.value.map(value => String(value)); pending.push(args);
              const command = args[0].toUpperCase(), count = args.findIndex(arg => arg.toUpperCase() === 'COUNT');
              if (mutation === 'history-count-ignored' && command === 'XREADGROUP' && count > 0 && args.at(-1) !== '>') {
                frame.children.splice(count, 2); bytes = encodeResp(frame); hits++;
              }
              if (mutation === 'autoclaim-scan-unbounded' && command === 'XAUTOCLAIM' && Number(args[4]) > 0 && count > 0) {
                frame.children[count + 1].value = Buffer.from('100'); bytes = encodeResp(frame); hits++;
              }
            } else {
              const args = pending.shift() ?? [], command = args[0]?.toUpperCase();
              if (mutation === 'exec-conflict-succeeds' && command === 'EXEC' && frame.value === null) { bytes = Buffer.from('*0\r\n'); hits++; }
              if (mutation === 'duplicate-ack-succeeds' && command === 'XACK' && frame.value === 0) { bytes = Buffer.from(':1\r\n'); hits++; }
              if (mutation === 'persist-loses-value') {
                if (command === 'PERSIST' && frame.value === 1) persisted = true;
                else if (command === 'GET' && persisted) { bytes = Buffer.from('$-1\r\n'); hits++; persisted = false; }
              }
              if (mutation === 'pubsub-ghost-count' && command === 'PUBLISH' && frame.value === 0) { bytes = Buffer.from(':1\r\n'); hits++; }
              if (mutation === 'frozen-pending-idle' && command === 'XPENDING' && args.length > 3 && frame.children) {
                for (const row of frame.children) if (row.children?.length === 4) { row.children[2].value = 0; hits++; }
                bytes = encodeResp(frame);
              }
              if (mutation === 'null-frame-swap') bytes = rewrite(frame, item => {
                if (item.value === null) { item.kind = item.kind === '$' ? '*' : '$'; if (item.kind === '*') item.children = null; else delete item.children; hits++; }
              });
              if (mutation === 'simple-as-bulk') bytes = rewrite(frame, item => {
                if (item.kind === '+') { item.kind = '$'; item.value = Buffer.from(item.value); hits++; }
              });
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
