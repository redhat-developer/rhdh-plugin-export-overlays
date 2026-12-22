// Defaults for the Kafka peer the orchestrator lane deploys in its namespace.
export const DEFAULT_KAFKA_CONFIG = {
  releaseName: "kafka-pq",
  // Strimzi 1.4.0+ PQC-ready (Java 25.0.5.1 + OpenSSL 3.5.10, JEP-527) — even non-stable.
  // TODO: switch to stable AMQ Streams 2.9 when available.
  imageRepository: "quay.io/strimzi/kafka",
  imageTag: "1.4.0-kafka-4.4.0",
  imageDigest:
    "sha256:701c73e93a5f3b0036b1007332eaa7a333aa164be9e623297062f9b3fda010a0",
  plainPort: 9092,
  tlsPort: 9093,
  controllerPort: 9094,
};
