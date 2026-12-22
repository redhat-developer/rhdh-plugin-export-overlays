# Kafka peer image for the PQC TLS lane

The orchestrator "Run as Event" tests need a Kafka broker whose TLS listener
negotiates a post-quantum key exchange, so the stock Kafka images are not
enough: the broker side needs a runtime that supports `X25519MLKEM768`.

What the image provides:

- **UBI 10.2 + Java 25** — JSSE with ML-KEM support. The Deployment in
  `../deployment.ts` sets `KAFKA_OPTS=-Djdk.tls.namedGroups=x25519_mlkem768`,
  so the SSL listener serves the hybrid group only and a classical-only client
  fails the handshake.
- **OpenSSL 3.5.x** with `OPENSSL_CONF=openssl-pq.cnf`, which restricts the
  group list to `X25519MLKEM768:MLKEM768` for the OpenSSL tools in the image
  (readiness probe, keystore generation). The Kafka broker itself is JSSE and
  takes its group list from `KAFKA_OPTS`, not from `OPENSSL_CONF`.
- **KRaft single-node Kafka 3.9** started by `entrypoint.sh`, which generates a
  self-signed keystore/truststore on first start and writes the listener and
  TLS settings into `config/kraft/server.properties`.
- Listeners: `PLAINTEXT` 9092 (workflow engine bootstrap), `SSL` 9093 (the PQC
  endpoint the handshake test probes), `CONTROLLER` 9094.

Readiness and liveness probes are defined in the Deployment manifest in
`../deployment.ts`, so the image needs no probe scripts of its own.

## Build and publish

```bash
./build-image.sh --push --tag quay.io/strimzi/kafka:1.4.0-kafka-4.4.0:latest
```

The Kafka tarball is downloaded on demand and must not be committed.

`build-image.sh --push` prints the manifest digest the registry serves. Pin it as
`imageDigest` in `../constants.ts`: a `:latest` tag can be repushed, and the
failure then looks like a flaky test rather than a changed image. The local image
ID printed by the build is not that digest, so pull the value from the push output.

## Current reference

`quay.io/strimzi/kafka:1.4.0-kafka-4.4.0` — upstream Strimzi image. If this lane
is kept, the image should move to an org-owned registry (for example
`quay.io/redhat-developer/rhdh-e2e-kafka-pq`) and the tag replaced with a
versioned one; the digest pin keeps the lane reproducible until then.
