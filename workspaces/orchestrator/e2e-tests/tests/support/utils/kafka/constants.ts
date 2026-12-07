// Default Kafka (TLS 1.3 / PQC-capable) settings for the orchestrator tests.
// Workspace-local because the published
// @red-hat-developer-hub/e2e-test-utils package does not expose Kafka helpers.
export const DEFAULT_KAFKA_CONFIG = {
  releaseName: "kafka-pq",
  imageRepository: "quay.io/aandriienko/kafka-ubi10.2",
  imageTag: "latest",
  plainPort: 9092,
  tlsPort: 9093,
  controllerPort: 9094,
};
