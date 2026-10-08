// Authored transport adapter. Validation follows pinned OTel charge.js; see upstream/NOTICE.md.
import cardValidator from 'simple-card-validator';
import { randomUUID } from 'node:crypto';
import { args, grpc, proto, serve, journal, identity, fault, failure, toNanos } from '../grpc.mjs';
const config = args();
const server = new grpc.Server();
server.addService(proto.PaymentService.service, {
  charge(call, callback) {
    const userId = identity(call);
    const { amount, creditCard: card } = call.request;
    journal(config.state, { service: 'payment', method: 'Charge', phase: 'received', userId, amount });
    if (fault(call) === 'payment-unavailable') return callback(failure(grpc.status.UNAVAILABLE, 'Payment gateway unavailable'));
    if (fault(call) === 'payment-delay') return;
    try {
      const details = cardValidator(card.creditCardNumber).getCardDetails();
      if (!details.valid) throw failure(grpc.status.INVALID_ARGUMENT, 'Credit card info is invalid.');
      if (!['visa', 'mastercard'].includes(details.card_type)) throw failure(grpc.status.INVALID_ARGUMENT, 'Only VISA or MasterCard is accepted.');
      const now = new Date();
      if (now.getFullYear() * 12 + now.getMonth() + 1 > card.creditCardExpirationYear * 12 + card.creditCardExpirationMonth)
        throw failure(grpc.status.INVALID_ARGUMENT, 'Credit card expired.');
      if (card.creditCardExpirationMonth < 1 || card.creditCardExpirationMonth > 12 || amount.currencyCode !== 'USD' ||
          amount.nanos < 0 || amount.nanos >= 1_000_000_000 || toNanos(amount) <= 0n)
        throw failure(grpc.status.INVALID_ARGUMENT, 'Invalid USD amount or expiration month.');
      const transactionId = randomUUID();
      journal(config.state, { service: 'payment', method: 'Charge', phase: 'captured', userId,
        amount, lastFour: card.creditCardNumber.slice(-4), transactionId });
      callback(null, { transactionId });
    } catch (error) { callback(error.code ? error : failure(grpc.status.INVALID_ARGUMENT, error.message)); }
  },
});
await serve(server, config.port);
