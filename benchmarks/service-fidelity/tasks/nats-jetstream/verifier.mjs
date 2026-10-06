import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectNats, jetstreamApi, pullMessages, ackMessage, deliveryMetadata } from '../../clients/nats.mjs';

const namespace = (seed, id) => `J${createHash('sha256').update(`${seed}:${id}`).digest('hex').slice(0, 16)}`;

function scenario(id, category, run) {
  return { id, category, async run({ host, port, seed }) {
    const stream = namespace(seed, id);
    const clients = [];
    const connect = async () => {
      const client = await connectNats({ host, port, prefix: `${stream}.client${clients.length}` });
      clients.push(client);
      return client;
    };
    const client = await connect();
    const api = async (suffix, body) => {
      const response = await jetstreamApi(client, suffix, body);
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      return response;
    };
    const createStream = config => api(`STREAM.CREATE.${stream}`, { name: stream, subjects: [`${stream}.events.>`], storage: 'memory', retention: 'limits', ...config });
    const createConsumer = (consumer, config = {}) => api(`CONSUMER.DURABLE.CREATE.${stream}.${consumer}`, {
      stream_name: stream,
      config: { durable_name: consumer, ack_policy: 'explicit', deliver_policy: 'all', ack_wait: 30_000_000_000, ...config },
    });
    const publish = async (subject, payload, headers) => {
      const response = (await client.request(subject, payload, { headers })).json();
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      assert.equal(response.stream, stream);
      return response;
    };
    try { await run({ stream, client, connect, api, createStream, createConsumer, publish }); }
    finally {
      // Cleanup uses a live connection even when the workflow intentionally disconnected.
      const live = clients.find(candidate => !candidate.socket.destroyed);
      if (live) await jetstreamApi(live, `STREAM.DELETE.${stream}`).catch(() => {});
      for (const connection of clients) connection.close();
    }
  } };
}

const infoUntil = async (client, stream, consumer, predicate) => {
  let info;
  for (let attempt = 0; attempt < 40; attempt++) {
    info = await jetstreamApi(client, `CONSUMER.INFO.${stream}.${consumer}`);
    if (predicate(info)) return info;
    await delay(25);
  }
  assert.ok(predicate(info), `Consumer state did not converge: ${JSON.stringify(info)}`);
};

export const scenarios = [
  scenario('durable-ack-floor-reconnect', 'durable-state', async ({ stream, client, connect, api, createStream, createConsumer, publish }) => {
    await createStream();
    await createConsumer('worker');
    const values = [1, 2, 3].map(value => `${stream}:${value}`);
    for (const value of values) await publish(`${stream}.events.orders`, value);
    const first = await pullMessages(client, stream, 'worker', 3);
    assert.deepEqual(first.messages.map(message => message.text()), values);
    assert.deepEqual(first.messages.map(deliveryMetadata).map(meta => [meta.streamSequence, meta.consumerSequence, meta.delivered]), [[1, 1, 1], [2, 2, 1], [3, 3, 1]]);
    await ackMessage(client, first.messages[1]);
    let info = await api(`CONSUMER.INFO.${stream}.worker`);
    assert.equal(info.num_ack_pending, 2);
    assert.equal(info.ack_floor.consumer_seq, 0);
    await ackMessage(client, first.messages[0]);
    info = await api(`CONSUMER.INFO.${stream}.worker`);
    assert.equal(info.ack_floor.consumer_seq, 2);
    assert.equal(info.ack_floor.stream_seq, 2);
    client.close();
    const reconnected = await connect();
    info = await jetstreamApi(reconnected, `CONSUMER.INFO.${stream}.worker`);
    assert.equal(info.num_ack_pending, 1);
    assert.equal(info.delivered.stream_seq, 3);
    const acknowledgement = (await reconnected.request(`${stream}.events.orders`, `${stream}:4`)).json();
    assert.equal(acknowledgement.seq, 4);
    const next = await pullMessages(reconnected, stream, 'worker');
    assert.equal(next.messages[0].text(), `${stream}:4`);
    await ackMessage(reconnected, first.messages[2]);
    await ackMessage(reconnected, next.messages[0]);
    info = await jetstreamApi(reconnected, `CONSUMER.INFO.${stream}.worker`);
    assert.equal(info.num_ack_pending, 0);
    assert.equal(info.ack_floor.consumer_seq, 4);
    assert.equal((await pullMessages(reconnected, stream, 'worker')).status, 404);
  }),
  scenario('nak-redelivery-and-exhaustion', 'redelivery', async ({ stream, client, api, createStream, createConsumer, publish }) => {
    await createStream();
    await createConsumer('worker', { max_deliver: 2 });
    await publish(`${stream}.events.retry`, `${stream}:retry`);
    await publish(`${stream}.events.retry`, `${stream}:done`);
    const first = await pullMessages(client, stream, 'worker', 2);
    assert.equal(first.messages.length, 2);
    await ackMessage(client, first.messages[1]);
    await ackMessage(client, first.messages[0], '-NAK');
    const retry = await pullMessages(client, stream, 'worker');
    assert.equal(retry.messages.length, 1, 'NAK must make the unacknowledged message available for redelivery');
    assert.equal(retry.messages[0].text(), `${stream}:retry`);
    const metadata = deliveryMetadata(retry.messages[0]);
    assert.equal(metadata.streamSequence, 1);
    assert.equal(metadata.consumerSequence, 3);
    assert.equal(metadata.delivered, 2);
    await ackMessage(client, retry.messages[0], '-NAK');
    const exhausted = await pullMessages(client, stream, 'worker', 1, { expires: 200_000_000 });
    assert.equal(exhausted.messages.length, 0);
    assert.equal(exhausted.status, 408);
    // A delivery limit is per consumer; it must not destroy the stream message.
    await createConsumer('inspection');
    const replay = await pullMessages(client, stream, 'inspection', 2);
    assert.deepEqual(replay.messages.map(message => message.text()), [`${stream}:retry`, `${stream}:done`]);
    for (const message of replay.messages) await ackMessage(client, message);
    assert.equal((await api(`STREAM.INFO.${stream}`)).state.messages, 2);
  }),
  scenario('pending-limit-release', 'backpressure', async ({ stream, client, createStream, createConsumer, publish }) => {
    await createStream();
    await createConsumer('worker', { max_ack_pending: 2, max_batch: 2 });
    for (let value = 1; value <= 4; value++) await publish(`${stream}.events.jobs`, `${stream}:${value}`);
    assert.equal((await pullMessages(client, stream, 'worker', 3)).status, 409);
    const first = await pullMessages(client, stream, 'worker', 2);
    assert.equal(first.messages.length, 2);
    const blocked = await pullMessages(client, stream, 'worker', 1, { expires: 200_000_000 });
    assert.equal(blocked.messages.length, 0);
    assert.equal(blocked.status, 408);
    await ackMessage(client, first.messages[1]);
    const third = await pullMessages(client, stream, 'worker');
    assert.equal(third.messages[0].text(), `${stream}:3`);
    assert.equal((await pullMessages(client, stream, 'worker', 1, { expires: 200_000_000 })).status, 408);
    await ackMessage(client, first.messages[0]);
    const fourth = await pullMessages(client, stream, 'worker');
    assert.equal(fourth.messages[0].text(), `${stream}:4`);
    for (const message of [...third.messages, ...fourth.messages]) await ackMessage(client, message);
    const info = await infoUntil(client, stream, 'worker', value => value.num_ack_pending === 0);
    assert.equal(info.ack_floor.stream_seq, 4);
    assert.equal((await pullMessages(client, stream, 'worker')).status, 404);
  }),
  scenario('filtered-replay-and-new-only', 'filtered-replay', async ({ stream, client, createStream, createConsumer, publish }) => {
    await createStream();
    const colors = ['red', 'blue', 'red', 'blue', 'red'];
    for (let index = 0; index < colors.length; index++) await publish(`${stream}.events.${colors[index]}`, `${stream}:${index + 1}`);
    await createConsumer('history', { filter_subject: `${stream}.events.red`, deliver_policy: 'by_start_sequence', opt_start_seq: 2 });
    const selected = await pullMessages(client, stream, 'history', 3);
    assert.deepEqual(selected.messages.map(message => deliveryMetadata(message).streamSequence), [3, 5]);
    assert.deepEqual(selected.messages.map(message => message.text()), [`${stream}:3`, `${stream}:5`]);
    assert.equal(selected.status, 408);
    for (const message of selected.messages) await ackMessage(client, message);
    await createConsumer('future', { filter_subject: `${stream}.events.blue`, deliver_policy: 'new' });
    assert.equal((await pullMessages(client, stream, 'future')).status, 404);
    await publish(`${stream}.events.red`, `${stream}:6`);
    await publish(`${stream}.events.blue`, `${stream}:7`);
    const future = await pullMessages(client, stream, 'future');
    assert.equal(future.messages[0].text(), `${stream}:7`);
    assert.equal(deliveryMetadata(future.messages[0]).streamSequence, 7);
    await ackMessage(client, future.messages[0]);
    const continuation = await pullMessages(client, stream, 'history');
    assert.equal(continuation.messages[0].text(), `${stream}:6`);
    await ackMessage(client, continuation.messages[0]);
  }),
  scenario('deduplication-and-retention', 'retention', async ({ stream, client, api, createStream, createConsumer, publish }) => {
    const capacity = 2 + Number.parseInt(stream.slice(-2), 16) % 4;
    const values = Array.from({ length: capacity + 2 }, (_, index) => `${stream}:entry${index}`);
    await createStream({ max_msgs: capacity, discard: 'old', duplicate_window: 60_000_000_000 });
    const subject = `${stream}.events.entries`;
    assert.equal((await publish(subject, values[0], { 'Nats-Msg-Id': `${stream}:first` })).seq, 1);
    assert.equal((await publish(subject, values[1], { 'Nats-Msg-Id': `${stream}:second` })).seq, 2);
    const duplicate = await publish(subject, 'must-not-overwrite', { 'Nats-Msg-Id': `${stream}:first` });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.seq, 1);
    assert.equal((await api(`STREAM.INFO.${stream}`)).state.messages, 2);
    for (let index = 2; index <= capacity; index++) await publish(subject, values[index]);
    const state = (await api(`STREAM.INFO.${stream}`)).state;
    assert.equal(state.messages, capacity);
    assert.equal(state.first_seq, 2);
    assert.equal(state.last_seq, capacity + 1);
    await createConsumer('reader');
    const retained = await pullMessages(client, stream, 'reader', capacity);
    assert.deepEqual(retained.messages.map(message => message.text()), values.slice(1, capacity + 1));
    assert.deepEqual(retained.messages.map(message => deliveryMetadata(message).streamSequence), Array.from({ length: capacity }, (_, index) => index + 2));
    for (const message of retained.messages) await ackMessage(client, message);
    assert.equal((await api(`STREAM.INFO.${stream}`)).state.messages, capacity);
    const purged = await api(`STREAM.PURGE.${stream}`);
    assert.equal(purged.success, true);
    assert.equal(purged.purged, capacity);
    const after = await publish(subject, values.at(-1));
    assert.equal(after.seq, capacity + 2);
    const fresh = await pullMessages(client, stream, 'reader');
    assert.equal(fresh.messages[0].text(), values.at(-1));
    await ackMessage(client, fresh.messages[0]);
  }),
  scenario('workqueue-filter-ownership', 'workqueue-retention', async ({ stream, client, api, createStream, createConsumer, publish }) => {
    await createStream({ retention: 'workqueue' });
    await createConsumer('red', { filter_subject: `${stream}.events.red` });
    const overlap = await jetstreamApi(client, `CONSUMER.DURABLE.CREATE.${stream}.overlap`, {
      stream_name: stream, config: { durable_name: 'overlap', ack_policy: 'explicit', filter_subject: `${stream}.events.>` },
    });
    assert.equal(overlap.error?.code, 400);
    await createConsumer('blue', { filter_subject: `${stream}.events.blue` });
    await publish(`${stream}.events.red`, `${stream}:red`);
    await publish(`${stream}.events.blue`, `${stream}:blue`);
    const red = await pullMessages(client, stream, 'red');
    const blue = await pullMessages(client, stream, 'blue');
    assert.equal(red.messages[0].text(), `${stream}:red`);
    assert.equal(blue.messages[0].text(), `${stream}:blue`);
    assert.equal((await api(`STREAM.INFO.${stream}`)).state.messages, 2);
    await ackMessage(client, red.messages[0]);
    assert.equal((await api(`STREAM.INFO.${stream}`)).state.messages, 1);
    await ackMessage(client, blue.messages[0], '-NAK');
    const retry = await pullMessages(client, stream, 'blue');
    assert.equal(retry.messages.length, 1, 'NAK must retain workqueue ownership until a subsequent ACK');
    assert.equal(retry.messages[0].text(), `${stream}:blue`);
    await ackMessage(client, retry.messages[0]);
    assert.equal((await api(`STREAM.INFO.${stream}`)).state.messages, 0);
    assert.equal((await pullMessages(client, stream, 'red')).status, 404);
    assert.equal((await pullMessages(client, stream, 'blue')).status, 404);
  }),
];
