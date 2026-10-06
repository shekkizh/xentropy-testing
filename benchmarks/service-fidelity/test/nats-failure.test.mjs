import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import net from 'node:net';
import test from 'node:test';
import { connectNats } from '../clients/nats.mjs';

test('a failed recovered request is a scenario failure, not a crashed verifier', { timeout: 6000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nats-verifier-failure-'));
  let child;
  let timer;
  try {
    // Replace only the transport import in the real scenario module. This local
    // fake supplies successful initial requests, then rejects the recovered
    // request while the responder is still awaiting its next delivery.
    const transport = join(directory, 'transport.mjs');
    await writeFile(transport, `
let active;
let requestId = 0;
const pending = new Map();
export async function connectNats() {
  return {
    async flush() {}, close() {},
    subscribe() {
      const queued = [];
      active = {
        deliver(message) { queued.push(message); },
        async next() {
          if (queued.length) return queued.shift();
          await new Promise(resolve => setTimeout(resolve, 30));
          throw new Error('Recovered request never reached responder');
        },
        unsubscribe() { active = null; }
      };
      return active;
    },
    request(subject, value) {
      if (value === 'no-service') return Promise.resolve({ status: 503, payload: Buffer.alloc(0) });
      if (value === 'recovered') return Promise.reject(new Error('Recovered request was dropped'));
      const reply = 'reply.' + ++requestId;
      const result = new Promise(resolve => pending.set(reply, resolve));
      active.deliver({ reply, text: () => value });
      return result;
    },
    publish(reply, value) { pending.get(reply)({ text: () => value }); pending.delete(reply); }
  };
}
`);
    const source = await readFile(new URL('../tasks/nats-routing/verifier.mjs', import.meta.url), 'utf8');
    const replaced = source.replace("from '../../clients/nats.mjs'", `from ${JSON.stringify(pathToFileURL(transport).href)}`);
    assert.notEqual(replaced, source);
    await writeFile(join(directory, 'routing.mjs'), replaced);
    await writeFile(join(directory, 'selected.mjs'), `import { scenarios as all } from './routing.mjs'; export const scenarios = [all.find(s => s.id === 'request-reply-lifecycle')];`);
    const request = join(directory, 'request.json');
    const output = join(directory, 'result.json');
    await writeFile(request, JSON.stringify({ verifier: join(directory, 'selected.mjs'), seed: 29, port: 1, timeoutMs: 2000 }));
    child = spawn(process.execPath, [fileURLToPath(new URL('../runtime/verify.mjs', import.meta.url)), request, output], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(code, 0, `Trusted verifier crashed instead of retaining scenario failure: ${stderr}`);
    const result = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(result.outcomes.length, 1);
    assert.equal(result.outcomes[0].id, 'request-reply-lifecycle');
    assert.equal(result.outcomes[0].status, 'failed');
    assert.match(result.outcomes[0].error, /Recovered request never reached responder/);
  } finally {
    clearTimeout(timer);
    child?.kill('SIGKILL');
    await rm(directory, { recursive: true, force: true });
  }
});

test('NATS flush on a failed connection creates no orphaned pong promise', { timeout: 4000 }, async () => {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    socket.write('INFO {"proto":1,"headers":true}\r\n');
    socket.on('data', bytes => { if (bytes.toString().includes('PING\r\n')) socket.write('PONG\r\n'); });
  });
  let client;
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    client = await connectNats({ host: '127.0.0.1', port: server.address().port });
    const failure = new Error('Connection already failed');
    client.failure = failure;
    await assert.rejects(client.flush(), error => error === failure);
    assert.equal(client.pongs.length, 0, 'A deferred pong must not be registered when sending is impossible');
  } finally {
    client?.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});
