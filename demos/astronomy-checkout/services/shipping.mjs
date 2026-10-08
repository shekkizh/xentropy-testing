// Authored gRPC adapter: the pinned upstream Rust shipping service uses HTTP.
import { randomUUID } from 'node:crypto';
import { args, grpc, proto, serve, journal, identity, fault, failure, fromNanos } from '../grpc.mjs';
const config = args();
const server = new grpc.Server();
function validate(request) {
  if (!request.address?.zipCode || !['US', 'CA'].includes(request.address.country) || !request.items.length)
    throw failure(grpc.status.INVALID_ARGUMENT, 'Shipping requires items, a postal code, and US or CA destination');
}
server.addService(proto.ShippingService.service, {
  getQuote(call, cb) {
    journal(config.state, { service: 'shipping', method: 'GetQuote', userId: identity(call), items: call.request.items });
    try {
      validate(call.request);
      const count = call.request.items.reduce((sum, item) => sum + item.quantity, 0);
      const base = call.request.address.country === 'US' ? 4_000_000_000n : 9_000_000_000n;
      cb(null, { costUsd: fromNanos(base + BigInt(count) * 750_000_000n) });
    } catch (error) { cb(error); }
  },
  shipOrder(call, cb) {
    journal(config.state, { service: 'shipping', method: 'ShipOrder', phase: 'received', userId: identity(call), items: call.request.items });
    if (fault(call) === 'shipping-unavailable') return cb(failure(grpc.status.UNAVAILABLE, 'Carrier unavailable'));
    try {
      validate(call.request);
      const trackingId = `ASTRO-${randomUUID()}`;
      journal(config.state, { service: 'shipping', method: 'ShipOrder', phase: 'dispatched', userId: identity(call), trackingId });
      cb(null, { trackingId });
    } catch (error) { cb(error); }
  },
});
await serve(server, config.port);
