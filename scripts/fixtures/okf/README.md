# OKF test fixtures

Bundles in the Open Knowledge Format (OKF), used by `scripts/test-agent-knowledge.ts`.

- `acme_retail/` and `crypto_bitcoin/` are copied unchanged (without their generated
  `viz.html`) from the `bundles/` directory of
  https://github.com/open-knowledge-format/open-knowledge-format at commit
  `527e81aff55992be21507e97004286789126f88c`.
- `appendix_a/` is the worked example of the specification's Appendix A (SPEC.md,
  OKF v0.3) written out as files. The executor and attester files it names are
  stubs, so that its path fields resolve.

That material is licensed under the Apache License, Version 2.0; see `LICENSE.md`.
