import net from 'node:net';
import { createHash } from 'node:crypto';

export class RespError extends Error {}
// Distinct sentinels survive text conversion: RESP2 null bulk and null array
// are different contract values, even though both often decode to JS null.
export const nullBulk = Object.freeze({ respType: 'null-bulk' });
export const nullArray = Object.freeze({ respType: 'null-array' });
export function wireType(value) {
  if (value === nullBulk || value === nullArray) return value.respType;
  if (value instanceof RespError) return 'error';
  if (Buffer.isBuffer(value)) return 'bulk';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return 'simple';
  if (Number.isSafeInteger(value)) return 'integer';
  return 'invalid';
}
const INCOMPLETE = Symbol('incomplete');

// The verifier uses real RESP framing, including byte lengths and partial frames.
function parse(buffer, offset = 0) {
  if (offset >= buffer.length) return INCOMPLETE;
  const end = buffer.indexOf('\r\n', offset + 1);
  if (end < 0) return INCOMPLETE;
  const kind = String.fromCharCode(buffer[offset]);
  const line = buffer.toString('utf8', offset + 1, end);
  let cursor = end + 2;
  if (kind === '+') return [line, cursor];
  if (kind === '-') return [new RespError(line), cursor];
  if (kind === ':') {
    if (!/^-?\d+$/.test(line) || !Number.isSafeInteger(Number(line))) throw new Error('Invalid RESP integer');
    return [Number(line), cursor];
  }
  if (kind === '$') {
    if (!/^-?\d+$/.test(line)) throw new Error('Invalid bulk length');
    const length = Number(line);
    if (length === -1) return [nullBulk, cursor];
    if (!Number.isSafeInteger(length) || length < 0) throw new Error('Invalid bulk length');
    if (buffer.length < cursor + length + 2) return INCOMPLETE;
    if (buffer.toString('ascii', cursor + length, cursor + length + 2) !== '\r\n') throw new Error('Invalid bulk terminator');
    return [Buffer.from(buffer.subarray(cursor, cursor + length)), cursor + length + 2];
  }
  if (kind === '*') {
    if (!/^-?\d+$/.test(line)) throw new Error('Invalid array length');
    const count = Number(line);
    if (count === -1) return [nullArray, cursor];
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid array length');
    const values = [];
    for (let i = 0; i < count; i++) {
      const child = parse(buffer, cursor);
      if (child === INCOMPLETE) return INCOMPLETE;
      values.push(child[0]); cursor = child[1];
    }
    return [values, cursor];
  }
  throw new Error(`Unsupported RESP2 frame ${kind}`);
}

export function encode(args) {
  const chunks = [Buffer.from(`*${args.length}\r\n`)];
  for (const value of args) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    chunks.push(Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from('\r\n'));
  }
  return Buffer.concat(chunks);
}

export function text(value) {
  return Buffer.isBuffer(value) ? value.toString('utf8') : Array.isArray(value) ? value.map(text) : value;
}
export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export const keyPrefix = (seed, scenario) => `bench:${createHash('sha256').update(`${seed}:${scenario}`).digest('hex').slice(0, 16)}:`;

export async function connect({ host = '127.0.0.1', port, timeoutMs = 2500 }) {
  const socket = net.createConnection({ host, port });
  let buffer = Buffer.alloc(0);
  let stopped;
  const queued = [], waiting = [];
  function fail(error) {
    stopped = error;
    for (const waiter of waiting.splice(0)) { clearTimeout(waiter.timer); waiter.reject(error); }
  }
  socket.on('data', chunk => {
    if (buffer.length + chunk.length > 8 * 1024 * 1024) {
      fail(new Error('RESP response exceeded 8 MiB limit')); socket.destroy(); return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    try {
      for (;;) {
        const frame = parse(buffer);
        if (frame === INCOMPLETE) break;
        buffer = buffer.subarray(frame[1]);
        const waiter = waiting.shift();
        if (waiter) { clearTimeout(waiter.timer); waiter.resolve(frame[0]); }
        else {
          if (queued.length >= 1024) throw new Error('RESP unsolicited frame limit exceeded');
          queued.push(frame[0]);
        }
      }
    } catch (error) { fail(error); socket.destroy(); }
  });
  socket.on('error', fail);
  socket.on('close', () => fail(stopped ?? new Error('RESP connection closed')));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('RESP connect timed out')); }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); resolve(); });
    socket.once('error', error => { clearTimeout(timer); reject(error); });
  });
  function receive(waitMs = timeoutMs) {
    if (queued.length) return Promise.resolve(queued.shift());
    if (stopped) return Promise.reject(stopped);
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = waiting.indexOf(waiter); if (index >= 0) waiting.splice(index, 1);
        reject(new Error('RESP response timed out'));
      }, waitMs);
      waiting.push(waiter);
    });
  }
  const client = {
    receive,
    send(...args) { socket.write(encode(args)); },
    async command(...args) { client.send(...args); return receive(); },
    async call(...args) { return text(await client.command(...args)); },
    async pipeline(commands) {
      socket.write(Buffer.concat(commands.map(encode)));
      const results = [];
      for (let i = 0; i < commands.length; i++) results.push(await receive());
      return results;
    },
    async fragmented(args) {
      const bytes = encode(args);
      const result = receive();
      // A server can reject an incomplete frame while fragments are still being
      // sent. Keep the pending receive handled until this method returns it.
      result.catch(() => {});
      // Split both headers and payload. A UTF-8 character can cross a boundary.
      for (let at = 0; at < bytes.length; at += 3) { socket.write(bytes.subarray(at, at + 3)); await delay(1); }
      return result;
    },
    close() { socket.destroy(); },
    async closed(waitMs = timeoutMs) {
      if (socket.destroyed && stopped) return;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { socket.off('close', onClose); reject(new Error('RESP connection did not close')); }, waitMs);
        function onClose() { clearTimeout(timer); resolve(); }
        socket.once('close', onClose);
      });
    },
  };
  return client;
}

export async function clients(context, count, body) {
  const opened = [];
  try {
    for (let i = 0; i < count; i++) opened.push(await connect(context));
    return await body(...opened);
  } finally { for (const client of opened) client.close(); }
}
