import net from 'node:net';

const CRLF = Buffer.from('\r\n');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function deadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

class Subscription {
  constructor(client, sid) {
    this.client = client;
    this.sid = sid;
    this.messages = [];
    this.waiters = [];
  }

  deliver(message) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(message);
    else {
      if (this.messages.length >= 512 || this.client.queuedBytes + message.wireBytes > 8_388_608) throw new Error('NATS verifier receive queue limit exceeded');
      this.client.queuedBytes += message.wireBytes;
      this.messages.push(message);
    }
  }

  async next(timeout = 2000) {
    if (this.messages.length) {
      const message = this.messages.shift();
      this.client.queuedBytes -= message.wireBytes;
      return message;
    }
    if (this.client.failure) throw this.client.failure;
    const waiter = deferred();
    this.waiters.push(waiter);
    try {
      return await deadline(waiter.promise, timeout, `NATS subscription ${this.sid}`);
    } finally {
      const index = this.waiters.indexOf(waiter);
      if (index >= 0) this.waiters.splice(index, 1);
    }
  }

  unsubscribe(maxMessages) {
    this.client.send(`UNSUB ${this.sid}${maxMessages === undefined ? '' : ` ${maxMessages}`}\r\n`);
    if (maxMessages === undefined) this.client.subscriptions.delete(this.sid);
  }

  takeAvailable() {
    const messages = this.messages.splice(0);
    for (const message of messages) this.client.queuedBytes -= message.wireBytes;
    return messages;
  }
}

/** Small native-wire client used only by the verifier, never by the candidate. */
export async function connectNats({ host, port, prefix = 'fidelity', echo = true }) {
  const socket = net.createConnection({ host, port });
  socket.setNoDelay(true);
  const info = deferred();
  const client = {
    socket,
    info: null,
    failure: null,
    subscriptions: new Map(),
    pongs: [],
    counter: 0,
    queuedBytes: 0,
    send(data) {
      if (this.failure) throw this.failure;
      socket.write(data);
    },
    subscribe(subject, queue) {
      if (this.subscriptions.size >= 128) throw new Error('NATS verifier subscription limit exceeded');
      const sid = String(++this.counter);
      const subscription = new Subscription(this, sid);
      this.subscriptions.set(sid, subscription);
      this.send(`SUB ${subject}${queue ? ` ${queue}` : ''} ${sid}\r\n`);
      return subscription;
    },
    publish(subject, data = '', { reply, headers } = {}) {
      const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      const destination = `${subject}${reply ? ` ${reply}` : ''}`;
      if (headers) {
        const header = Buffer.from(`NATS/1.0\r\n${Object.entries(headers).flatMap(([key, values]) =>
          (Array.isArray(values) ? values : [values]).map(value => `${key}: ${value}\r\n`)).join('')}\r\n`);
        this.send(Buffer.concat([
          Buffer.from(`HPUB ${destination} ${header.length} ${header.length + payload.length}\r\n`),
          header, payload, CRLF,
        ]));
      } else {
        this.send(Buffer.concat([Buffer.from(`PUB ${destination} ${payload.length}\r\n`), payload, CRLF]));
      }
    },
    async flush(timeout = 2000) {
      if (this.failure) throw this.failure;
      if (this.pongs.length >= 64) throw new Error('NATS verifier PING limit exceeded');
      const pong = deferred();
      this.pongs.push(pong);
      this.send('PING\r\n');
      return deadline(pong.promise, timeout, 'NATS PING');
    },
    async request(subject, data = '', options = {}) {
      const inbox = `${prefix}.inbox.${++this.counter}`;
      const subscription = this.subscribe(inbox);
      try {
        this.publish(subject, data, { ...options, reply: inbox });
        return await subscription.next(options.timeout ?? 2000);
      } finally {
        subscription.unsubscribe();
      }
    },
    close() {
      socket.destroy();
    },
  };

  let buffer = Buffer.alloc(0);
  let frame = null;
  const fail = error => {
    client.failure ??= error;
    info.reject(error);
    for (const pong of client.pongs.splice(0)) pong.reject(error);
    for (const subscription of client.subscriptions.values()) {
      for (const waiter of subscription.waiters.splice(0)) waiter.reject(error);
    }
  };
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('NATS connection closed')));
  socket.on('data', chunk => {
    if (buffer.length + chunk.length > 2_097_152) {
      fail(new Error('NATS verifier input buffer limit exceeded'));
      socket.destroy();
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    try {
      for (;;) {
        if (frame) {
          if (buffer.length < frame.total + 2) return;
          if (!buffer.subarray(frame.total, frame.total + 2).equals(CRLF)) throw new Error('Invalid NATS payload terminator');
          const headerText = buffer.subarray(0, frame.headerBytes).toString();
          const headers = {};
          const statusMatch = /^NATS\/1\.0(?: (\d+)(?: (.*))?)?/.exec(headerText);
          for (const line of headerText.split('\r\n').slice(1)) {
            const colon = line.indexOf(':');
            if (colon >= 0) {
              const key = line.slice(0, colon).toLowerCase();
              (headers[key] ??= []).push(line.slice(colon + 1).trim());
            }
          }
          const payload = Buffer.from(buffer.subarray(frame.headerBytes, frame.total));
          client.subscriptions.get(frame.sid)?.deliver({
            subject: frame.subject, reply: frame.reply, payload, headers,
            wireBytes: frame.total,
            status: statusMatch?.[1] ? Number(statusMatch[1]) : null,
            description: statusMatch?.[2] ?? '',
            text: () => payload.toString(),
            json: () => JSON.parse(payload.toString()),
          });
          buffer = buffer.subarray(frame.total + 2);
          frame = null;
          continue;
        }
        const end = buffer.indexOf(CRLF);
        if (end < 0) return;
        const line = buffer.subarray(0, end).toString();
        buffer = buffer.subarray(end + 2);
        const parts = line.split(/ +/);
        switch (parts[0]) {
          case 'INFO':
            client.info = JSON.parse(line.slice(5));
            info.resolve(client.info);
            break;
          case 'PING': socket.write('PONG\r\n'); break;
          case 'PONG': client.pongs.shift()?.resolve(); break;
          case '+OK': break;
          case '-ERR': throw new Error(`NATS server error: ${line}`);
          case 'MSG':
          case 'HMSG': {
            const withHeaders = parts[0] === 'HMSG';
            const hasReply = parts.length === (withHeaders ? 6 : 5);
            const total = Number(parts.at(-1));
            const headerBytes = withHeaders ? Number(parts.at(-2)) : 0;
            if (!Number.isSafeInteger(total) || total < 0 || total > 1_048_576 || !Number.isSafeInteger(headerBytes) || headerBytes < 0 || headerBytes > total) {
              throw new Error('Invalid NATS frame length');
            }
            frame = { subject: parts[1], sid: parts[2], reply: hasReply ? parts[3] : null, total, headerBytes };
            break;
          }
          default: throw new Error(`Unsupported NATS server frame: ${line}`);
        }
      }
    } catch (error) {
      fail(error);
      socket.destroy();
    }
  });
  try {
    await deadline(info.promise, 2000, 'NATS INFO');
    client.send(`CONNECT ${JSON.stringify({ verbose: false, pedantic: false, protocol: 1, lang: 'node', version: '1.0.0', headers: true, no_responders: true, echo })}\r\n`);
    await client.flush();
    return client;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function jetstreamApi(client, suffix, body = {}) {
  const response = await client.request(`$JS.API.${suffix}`, JSON.stringify(body));
  if (response.status) throw new Error(`JetStream transport status ${response.status}: ${response.description}`);
  return response.json();
}

export async function pullMessages(client, stream, consumer, batch = 1, options = {}) {
  const inbox = `_PULL.${stream}.${consumer}.${++client.counter}`;
  const subscription = client.subscribe(inbox);
  try {
    client.publish(`$JS.API.CONSUMER.MSG.NEXT.${stream}.${consumer}`, JSON.stringify({ batch, no_wait: true, ...options }), { reply: inbox });
    const messages = [];
    while (messages.length < batch) {
      const message = await subscription.next();
      if (message.status) return { messages, status: message.status, description: message.description };
      messages.push(message);
    }
    return { messages, status: null, description: '' };
  } finally {
    subscription.unsubscribe();
  }
}

export async function ackMessage(client, message, kind = '+ACK') {
  if (!message.reply?.startsWith('$JS.ACK.')) throw new Error('JetStream delivery has no ACK reply subject');
  if (kind === '+ACK') await client.request(message.reply, kind);
  else {
    client.publish(message.reply, kind);
    await client.flush();
  }
}

export function deliveryMetadata(message) {
  const fields = message.reply?.split('.') ?? [];
  if (fields.length !== 9 || fields[0] !== '$JS' || fields[1] !== 'ACK') throw new Error('Invalid JetStream ACK subject');
  return { delivered: Number(fields[4]), streamSequence: Number(fields[5]), consumerSequence: Number(fields[6]), pending: Number(fields[8]) };
}
