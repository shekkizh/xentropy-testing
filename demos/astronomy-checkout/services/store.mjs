import { args, grpc, proto, serve, journal, identity, failure } from '../grpc.mjs';
const config = args();
const carts = new Map();
const products = [
  { id: 'telescope', name: 'Reflector telescope', priceUsd: { currencyCode: 'USD', units: '129', nanos: 750000000 } },
  { id: 'star-map', name: 'Star map', priceUsd: { currencyCode: 'USD', units: '8', nanos: 625000000 } },
];
const server = new grpc.Server();
server.addService(proto.CartService.service, {
  addItem(call, cb) {
    const { userId, item } = call.request;
    if (!products.some(p => p.id === item.productId) || item.quantity <= 0 || item.quantity > 100)
      return cb(failure(grpc.status.INVALID_ARGUMENT, 'Unknown product or invalid quantity'));
    const cart = carts.get(userId) || [];
    const existing = cart.find(entry => entry.productId === item.productId);
    if (existing) existing.quantity += item.quantity; else cart.push({ ...item });
    carts.set(userId, cart);
    journal(config.state, { service: 'cart', method: 'AddItem', userId, item }); cb(null, {});
  },
  getCart(call, cb) { cb(null, { userId: call.request.userId, items: carts.get(call.request.userId) || [] }); },
  emptyCart(call, cb) {
    carts.set(call.request.userId, []);
    journal(config.state, { service: 'cart', method: 'EmptyCart', userId: call.request.userId }); cb(null, {});
  },
});
server.addService(proto.ProductCatalogService.service, {
  getProduct(call, cb) {
    const product = products.find(p => p.id === call.request.id);
    journal(config.state, { service: 'catalog', method: 'GetProduct', userId: identity(call), productId: call.request.id });
    cb(product ? null : failure(grpc.status.NOT_FOUND, 'Product not found'), product);
  },
  listProducts(call, cb) { cb(null, { products }); },
  searchProducts(call, cb) { cb(null, { results: products.filter(p => p.name.toLowerCase().includes(call.request.query.toLowerCase())) }); },
});
await serve(server, config.port);
