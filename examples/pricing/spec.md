# Product price quote

POST /pricing/quote accepts a SKU and a positive integer quantity.
Use catalog.json as the complete price catalog. Prices are integer cents.
For a known SKU, return HTTP 200 with the requested sku, currency from the
catalog entry, and subtotalCents equal to unitCents multiplied by quantity.
For an unknown SKU, return HTTP 404 with {"error":"unknown_sku"}.
There are no discounts, taxes, shipping charges, or minimum-order charges.
This operation is a stateless quote: it never charges a customer or creates an
order. Stock availability is checked by the separate inventory component.
