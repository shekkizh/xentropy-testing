# Historical benchmark fixture

`pricing/` is copied byte-for-byte from `examples/pricing/` at repository commit
`33f14af`. Main removed structured component examples while this exploration was
running. Keeping the fixture here makes the measured comparison reproducible
without reintroducing structured components into the production platform.

The Eve experiment's offline test checks component revision, prompt hash and
schema hash against every retained live measurement. Expected answers belong to
the evaluator and are not part of this provider fixture.
