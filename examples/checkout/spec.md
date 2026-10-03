# Checkout quote

POST /checkout/quote combines successful results from three other components:
inventory provides fulfillable, pricing provides subtotalCents and currency,
and shipping provides sku and shippingCents. The caller must bind all three
results from quotes for the same SKU and quantity. This operation does not call
upstream services itself.

If fulfillable is false, return HTTP 409 with
{"error":"insufficient_inventory"}. Otherwise return HTTP 200 with the input
sku and currency, and totalCents equal to subtotalCents plus shippingCents.
There are no extra fees or taxes. The result is a quote only: it does not
create an order, reserve inventory, take a payment, or persist any state.

An upstream HTTP error is not a valid quote. A workflow must stop before this
operation when pricing or shipping did not return a successful quote; it must
not invent missing charges or treat a failed dependency as a zero charge.
