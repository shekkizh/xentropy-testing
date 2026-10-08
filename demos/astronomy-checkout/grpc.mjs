import grpc from '@grpc/grpc-js';
import protoLoader from '@grpc/proto-loader';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
export { grpc };
export const proto = grpc.loadPackageDefinition(protoLoader.loadSync(
  fileURLToPath(new URL('./upstream/demo.proto', import.meta.url)),
  { longs: String, enums: String, defaults: true, oneofs: true },
)).oteldemo;
export function args() {
  const values = {};
  for (let i = 2; i < process.argv.length; i += 2) values[process.argv[i].slice(2)] = process.argv[i + 1];
  return values;
}
export function journal(path, event) { appendFileSync(path, `${JSON.stringify({ atNs: String(process.hrtime.bigint()), ...event })}\n`); }
export function metadata(userId, fault = '') {
  const md = new grpc.Metadata(); md.set('x-user-id', userId);
  if (fault) md.set('x-demo-fault', fault); return md;
}
export function identity(call) { return String(call.metadata.get('x-user-id')[0] || 'anonymous'); }
export function fault(call) { return String(call.metadata.get('x-demo-fault')[0] || ''); }
export function failure(code, details) { return Object.assign(new Error(details), { code }); }
export function client(service, port) { return new proto[service](`127.0.0.1:${port}`, grpc.credentials.createInsecure()); }
export function rpc(connection, method, request, md = new grpc.Metadata(), timeout = 1500) {
  return new Promise((resolve, reject) => connection[method](request, md,
    { deadline: Date.now() + timeout }, (error, response) => error ? reject(error) : resolve(response)));
}
export async function serve(server, port) {
  const actualPort = await new Promise((resolve, reject) => server.bindAsync(`127.0.0.1:${port}`, grpc.ServerCredentials.createInsecure(),
    (error, actualPort) => error ? reject(error) : resolve(actualPort)));
  console.log(JSON.stringify({ ready: true, port: actualPort }));
  process.on('SIGTERM', () => server.forceShutdown());
}
export function toNanos(money) { return BigInt(money.units) * 1_000_000_000n + BigInt(money.nanos); }
export function fromNanos(amount) {
  return { currencyCode: 'USD', units: String(amount / 1_000_000_000n), nanos: Number(amount % 1_000_000_000n) };
}
