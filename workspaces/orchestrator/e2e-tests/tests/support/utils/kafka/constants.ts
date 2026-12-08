// Defaults for the Kafka peer the orchestrator lane deploys in its namespace.
export const DEFAULT_KAFKA_CONFIG = {
  releaseName: "kafka-pq",
  // Built from image/Containerfile. Pinned by digest: a mutable tag can be
  // repushed, which makes a lane failure impossible to trace.
  imageRepository: "quay.io/aandriienko/kafka-ubi10.2",
  imageTag: "latest",
  imageDigest:
    "sha256:e34e1ef00e93f3a1f755eb28c10c8adf28eda32a2fce319cc3654bf6104b429c",
  plainPort: 9092,
  tlsPort: 9093,
  controllerPort: 9094,
};
