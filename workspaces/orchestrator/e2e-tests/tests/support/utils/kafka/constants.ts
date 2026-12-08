// Defaults for the Kafka peer the orchestrator lane deploys in its namespace.
export const DEFAULT_KAFKA_CONFIG = {
  releaseName: "kafka-pq",
  // Built from image/Containerfile. Pinned by digest: a mutable tag can be
  // repushed, which makes a lane failure impossible to trace.
  imageRepository: "quay.io/aandriienko/kafka-ubi10.2",
  imageTag: "latest",
  imageDigest:
    "sha256:31bf498ed18b77a50dba0a93917353ab2e06c23677afbbdbb4b2b68348af4494",
  plainPort: 9092,
  tlsPort: 9093,
  controllerPort: 9094,
};
