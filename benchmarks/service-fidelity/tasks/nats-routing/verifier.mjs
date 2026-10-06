import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectNats } from '../../clients/nats.mjs';

const namespace = (seed, id) => `n${createHash('sha256').update(`${seed}:${id}`).digest('hex').slice(0, 16)}`;
const receive = async (subscription, count) => {
  const messages = [];
  for (let index = 0; index < count; index++) messages.push(await subscription.next());
  return messages;
};
const empty = async subscription => assert.rejects(subscription.next(120), /timed out/);

function scenario(id, category, run) {
  return { id, category, async run({ host, port, seed }) {
    const prefix = namespace(seed, id);
    const clients = [];
    const connect = async options => {
      const client = await connectNats({ host, port, prefix: `${prefix}.client${clients.length}`, ...options });
      clients.push(client);
      return client;
    };
    try { await run({ prefix, connect }); }
    finally { for (const client of clients) client.close(); }
  } };
}

export const scenarios = [
  scenario('overlapping-subjects', 'subject-routing', async ({ prefix, connect }) => {
    const subscriber = await connect();
    const publisher = await connect();
    const exact = subscriber.subscribe(`${prefix}.orders.eu`);
    const star = subscriber.subscribe(`${prefix}.orders.*`);
    const tail = subscriber.subscribe(`${prefix}.orders.>`);
    const unrelated = subscriber.subscribe(`${prefix}.invoice.>`);
    await subscriber.flush();
    const canonical = [`${prefix}.orders`, `${prefix}.orders.eu`, `${prefix}.orders.eu.paid`, `${prefix}.orders.us`];
    const rotation = Number.parseInt(prefix.slice(-2), 16) % canonical.length;
    const subjects = [...canonical.slice(rotation), ...canonical.slice(0, rotation)];
    subjects.forEach((subject, index) => publisher.publish(subject, `${prefix}:${index}`));
    await publisher.flush();
    assert.deepEqual((await receive(exact, 1)).map(message => message.subject), [canonical[1]]);
    assert.deepEqual((await receive(star, 2)).map(message => message.subject), subjects.filter(subject => [canonical[1], canonical[3]].includes(subject)));
    assert.deepEqual((await receive(tail, 3)).map(message => message.subject), subjects.filter(subject => subject !== canonical[0]));
    await Promise.all([empty(exact), empty(star), empty(tail), empty(unrelated)]);
    star.unsubscribe();
    await subscriber.flush();
    publisher.publish(canonical[1], 'after-unsubscribe');
    assert.equal((await exact.next()).text(), 'after-unsubscribe');
    assert.equal((await tail.next()).text(), 'after-unsubscribe');
    await empty(star);
  }),
  scenario('queue-membership', 'queue-delivery', async ({ prefix, connect }) => {
    const observerClient = await connect();
    const workerA = await connect();
    const workerB = await connect();
    const auditClient = await connect();
    const publisher = await connect();
    const subject = `${prefix}.jobs`;
    const observer = observerClient.subscribe(subject);
    const first = workerA.subscribe(subject, 'workers');
    const second = workerB.subscribe(subject, 'workers');
    const audit = auditClient.subscribe(subject, 'audit');
    await Promise.all([observerClient.flush(), workerA.flush(), workerB.flush(), auditClient.flush()]);
    const count = 7 + Number.parseInt(prefix.slice(-2), 16) % 11;
    const values = Array.from({ length: count }, (_, index) => `${prefix}:${index}`);
    for (const value of values) publisher.publish(subject, value);
    await publisher.flush();
    assert.deepEqual((await receive(observer, values.length)).map(message => message.text()), values);
    assert.deepEqual((await receive(audit, values.length)).map(message => message.text()), values);
    for (let attempt = 0; attempt < 100 && first.messages.length + second.messages.length < values.length; attempt++) await delay(10);
    await delay(50);
    assert.deepEqual([...first.takeAvailable(), ...second.takeAvailable()].map(message => message.text()).sort(), [...values].sort());
    first.unsubscribe();
    await workerA.flush();
    publisher.publish(subject, 'handoff');
    assert.equal((await second.next()).text(), 'handoff');
    assert.equal((await observer.next()).text(), 'handoff');
    assert.equal((await audit.next()).text(), 'handoff');
    await Promise.all([empty(first), empty(second), empty(observer), empty(audit)]);
  }),
  scenario('request-reply-lifecycle', 'request-reply', async ({ prefix, connect }) => {
    const responder = await connect();
    const requester = await connect();
    const subject = `${prefix}.service`;
    const subscription = responder.subscribe(subject);
    await responder.flush();
    const inputs = Array.from({ length: 3 + Number.parseInt(prefix.slice(-2), 16) % 4 }, (_, index) => `${prefix}:request${index}`);
    const responses = inputs.map(input => requester.request(subject, input));
    // A broken candidate may fail before the requests are awaited below.
    // Attach rejection handlers immediately so cleanup cannot crash the grader.
    for (const response of responses) response.catch(() => {});
    const requests = await receive(subscription, inputs.length);
    // Reply in reverse order to expose cross-request correlation mistakes.
    for (const message of requests.reverse()) {
      assert.ok(message.reply);
      responder.publish(message.reply, `${message.text()}:reply`);
    }
    assert.deepEqual((await Promise.all(responses)).map(message => message.text()), inputs.map(input => `${input}:reply`));
    subscription.unsubscribe();
    await responder.flush();
    const absent = await requester.request(subject, 'no-service');
    assert.equal(absent.status, 503);
    assert.equal(absent.payload.length, 0);
    const replacement = responder.subscribe(subject);
    await responder.flush();
    const recovered = requester.request(subject, 'recovered');
    // The request may reject before the responder's receive finishes. Preserve
    // that failure for the await below without an unhandled rejection.
    recovered.catch(() => {});
    const message = await replacement.next();
    responder.publish(message.reply, message.payload);
    assert.equal((await recovered).text(), 'recovered');
  }),
  scenario('binary-framing-and-headers', 'wire-framing', async ({ prefix, connect }) => {
    const subscriber = await connect();
    const publisher = await connect();
    const subject = `${prefix}.bytes`;
    const subscription = subscriber.subscribe(subject);
    await subscriber.flush();
    const payload = Buffer.concat([Buffer.from(`value:${prefix}:λ\r\nPING\r\n`), Buffer.alloc(1 + Number.parseInt(prefix.slice(-2), 16) % 113, 0xff), Buffer.from([0, 1])]);
    const frame = Buffer.concat([Buffer.from(`PUB ${subject} ${payload.length}\r\n`), payload, Buffer.from('\r\n')]);
    for (let offset = 0; offset < frame.length; offset += 7) {
      publisher.send(frame.subarray(offset, offset + 7));
      await delay(2);
    }
    publisher.send(`PUB ${subject} 0\r\n\r\nPUB ${subject} 4\r\nnext\r\n`);
    publisher.publish(subject, payload, { headers: { 'X-Trace': [prefix, 'second'], 'X-Kind': 'binary' } });
    await publisher.flush();
    const messages = await receive(subscription, 4);
    assert.deepEqual(messages[0].payload, payload);
    assert.equal(messages[1].payload.length, 0);
    assert.equal(messages[2].text(), 'next');
    assert.deepEqual(messages[3].payload, payload);
    assert.deepEqual(messages[3].headers['x-trace'], [prefix, 'second']);
    assert.deepEqual(messages[3].headers['x-kind'], ['binary']);
    await empty(subscription);
  }),
  scenario('echo-and-cumulative-unsubscribe', 'subscription-lifecycle', async ({ prefix, connect }) => {
    const quiet = await connect({ echo: false });
    const external = await connect();
    const subject = `${prefix}.events`;
    const own = quiet.subscribe(subject);
    const remote = external.subscribe(subject);
    await Promise.all([quiet.flush(), external.flush()]);
    quiet.publish(subject, 'self');
    assert.equal((await remote.next()).text(), 'self');
    await empty(own);
    external.publish(subject, 'first');
    assert.equal((await own.next()).text(), 'first');
    assert.equal((await remote.next()).text(), 'first');
    own.unsubscribe(2); // Two total deliveries, including the already received one.
    await quiet.flush();
    external.publish(subject, 'second');
    external.publish(subject, 'third');
    assert.equal((await own.next()).text(), 'second');
    assert.deepEqual((await receive(remote, 2)).map(message => message.text()), ['second', 'third']);
    await empty(own);
    const renewed = quiet.subscribe(subject);
    await quiet.flush();
    external.publish(subject, 'renewed');
    assert.equal((await renewed.next()).text(), 'renewed');
  }),
];
