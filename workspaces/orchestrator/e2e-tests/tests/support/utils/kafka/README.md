# Kafka peer image for the PQC TLS lane

The orchestrator "Run as Event" tests need a Kafka broker whose TLS listener
negotiates a post-quantum key exchange, so the stock Kafka images are not
enough: the broker side needs a runtime that supports `X25519MLKEM768`.

What the lane uses:

- **Custom UBI 10.2 + Java 25 image** `quay.io/aandriienko/kafka-ubi10.2` built from `image/Containerfile` (Java 25.0.5.1 + OpenSSL 3.5.10, JEP-527). Keep `image/` sources for rebuilds.
  - TODO: switch to stable **AMQ Streams** `registry.redhat.io/amq-streams/kafka-...:2.9` or upstream Strimzi `1.4.0` when available as operator image — currently Strimzi `1.4.0-kafka-4.4.0` requires Strimzi operator, not plain `Deployment`.
- **Deployment** `../deployment.ts` sets `KAFKA_OPTS=-Djdk.tls.namedGroups=X25519MLKEM768` in `constants.ts`, so the SSL listener `9093` serves hybrid only; `9092` stays `PLAINTEXT` for the `lock-flow` workflow consumer.
- Listeners: `PLAINTEXT` 9092, `SSL` 9093 (PQC, `TLSv1.3`), `CONTROLLER` 9094.

Pinned by digest in `../constants.ts` for reproducibility.
