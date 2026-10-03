# Shipping quote

POST /shipping/quote receives sku, quantity, and fulfillable from inventory.
If fulfillable is false, return HTTP 409 with {"error":"insufficient_inventory"}.
Otherwise return HTTP 200 with the same sku, currency "USD", and shippingCents
calculated as 500 + 100 * quantity. There are no other charges or side effects.
If the shipping carrier is unavailable, return HTTP 503 with
{"error":"shipping_unavailable"}. Carrier availability is checked before stock.
Assume the carrier is available under normal operating conditions.
