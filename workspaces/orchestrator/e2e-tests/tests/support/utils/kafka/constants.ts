// Default Kafka (TLS 1.3 / PQC-capable) settings for the orchestrator tests.
// Workspace-local because the published
// @red-hat-developer-hub/e2e-test-utils package does not expose Kafka helpers.
export const DEFAULT_KAFKA_CONFIG = {
  releaseName: "kafka-pq",
  // Built from tests/support/utils/kafka/image/Containerfile. The digest pins
  // the exact manifest: a mutable tag can be repushed and the lane then fails
  // for a reason nothing in the repo explains.
  imageRepository: "quay.io/aandriienko/kafka-ubi10.2",
  imageTag: "latest",
  imageDigest:
    "sha256:e34e1ef00e93f3a1f755eb28c10c8adf28eda32a2fce319cc3654bf6104b429c",
  plainPort: 9092,
  tlsPort: 9093,
  controllerPort: 9094,
};
