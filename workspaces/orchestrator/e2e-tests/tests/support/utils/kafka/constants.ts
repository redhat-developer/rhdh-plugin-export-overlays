// Kafka via Strimzi operator (1.4.0 PQC) — image from operator, not plain Deployment.
// Kept for plain fallback (KAFKA_USE_OPERATOR=false) — TODO remove when operator stable.
export const DEFAULT_KAFKA_CONFIG = {
  releaseName: "my-cluster",
  imageRepository: "quay.io/strimzi/kafka",
  imageTag: "1.4.0-kafka-4.4.0",
  imageDigest:
    "sha256:701c73e93a5f3b0036b1007332eaa7a333aa164be9e623297062f9b3fda010a0",
  plainPort: 9092,
  tlsPort: 9093,
  controllerPort: 9094,
};
