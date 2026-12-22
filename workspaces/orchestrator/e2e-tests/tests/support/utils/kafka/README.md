# Kafka peer image for the PQC TLS lane

The orchestrator "Run as Event" tests need a Kafka broker whose TLS listener
negotiates a post-quantum key exchange, so the stock Kafka images are not
enough: the broker side needs a runtime that supports `X25519MLKEM768`.

What the lane uses:

- **Strimzi 1.4.0+ PQC image** `quay.io/strimzi/kafka:1.4.0-kafka-4.4.0` (Java 25.0.5.1 + OpenSSL 3.5.10, JEP-527) — even non-stable tags are OK. TODO switch to stable AMQ Streams 2.9 when available.
  - Deployed via **Strimzi operator** (`community-operators` `stable`, `Kafka` 4.4.0, `KafkaNodePool` broker/controller) with `jvmOptions: X25519MLKEM768` for hybrid-only.
- **Deployment** `../deployment.ts` sets `KAFKA_OPTS=-Djdk.tls.namedGroups=X25519MLKEM768` in `constants.ts`, so the SSL listener `9093` serves hybrid only; `9092` stays `PLAINTEXT` for the `lock-flow` workflow consumer.
- Listeners: `PLAINTEXT` 9092, `SSL` 9093 (PQC, `TLSv1.3`), `CONTROLLER` 9094.

Pinned by digest in `../constants.ts` for reproducibility.
