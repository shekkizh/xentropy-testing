import { randomUUID } from 'node:crypto';
import { args, grpc, proto, serve, journal, client, rpc, failure, toNanos, fromNanos } from '../grpc.mjs';
const config = args();
const cart = client('CartService', config.store);
const catalog = client('ProductCatalogService', config.store);
const shipping = client('ShippingService', config.shipping);
const payment = client('PaymentService', config.payment);
const server = new grpc.Server();
const inFlight = new Set();
server.addService(proto.CheckoutService.service, {
  async placeOrder(call, cb) {
    const { userId, address, creditCard, userCurrency } = call.request;
    if (inFlight.has(userId)) return cb(failure(grpc.status.ABORTED, 'Checkout already in progress for this user'));
    inFlight.add(userId);
    journal(config.state, { service: 'checkout', method: 'PlaceOrder', phase: 'started', userId });
    try {
      if (userCurrency !== 'USD') throw failure(grpc.status.INVALID_ARGUMENT, 'This bounded demo supports USD only');
      const basket = await rpc(cart, 'getCart', { userId }, call.metadata);
      if (!basket.items.length) throw failure(grpc.status.FAILED_PRECONDITION, 'Cart is empty');
      const items = [];
      let subtotal = 0n;
      for (const item of basket.items) {
        const product = await rpc(catalog, 'getProduct', { id: item.productId }, call.metadata);
        const lineAmount = toNanos(product.priceUsd) * BigInt(item.quantity);
        subtotal += lineAmount; items.push({ item, cost: fromNanos(lineAmount) });
      }
      const quote = await rpc(shipping, 'getQuote', { address, items: basket.items }, call.metadata);
      const total = fromNanos(subtotal + toNanos(quote.costUsd));
      const charge = await rpc(payment, 'charge', { amount: total, creditCard }, call.metadata, 350);
      const dispatch = await rpc(shipping, 'shipOrder', { address, items: basket.items }, call.metadata);
      await rpc(cart, 'emptyCart', { userId }, call.metadata);
      const order = { orderId: randomUUID(), shippingTrackingId: dispatch.trackingId,
        shippingCost: quote.costUsd, shippingAddress: address, items };
      journal(config.state, { service: 'checkout', method: 'PlaceOrder', phase: 'committed', userId,
        transactionId: charge.transactionId, order, total }); cb(null, { order });
    } catch (error) {
      journal(config.state, { service: 'checkout', method: 'PlaceOrder', phase: 'failed', userId, code: error.code }); cb(error);
    } finally { inFlight.delete(userId); }
  },
});
await serve(server, config.port);
