# Kafka peer for the PQC TLS lane

The orchestrator "Run as Event" tests need a Kafka broker whose TLS listener
negotiates a post-quantum hybrid key exchange.

What the lane uses:

- **Strimzi 1.4.0+ PQC image** `quay.io/strimzi/kafka:1.4.0-kafka-4.4.0` — UBI + Java 25.0.5.1 + OpenSSL 3.5.10 with JEP-527 (`x25519mlkem768` in default groups). No custom build needed.
  - TODO: switch to stable **AMQ Streams** `registry.redhat.io/amq-streams/kafka-...:2.9` when it ships with Java 25.
- **Deployment** `../deployment.ts` sets `KAFKA_OPTS=-Djdk.tls.namedGroups=X25519MLKEM768` in `constants.ts`, so the SSL listener `9093` serves hybrid only; `9092` stays `PLAINTEXT` for the `lock-flow` workflow consumer.
- Listeners: `PLAINTEXT` 9092, `SSL` 9093 (PQC, `TLSv1.3`), `CONTROLLER` 9094.

Pinned by digest in `../constants.ts` for reproducibility.
