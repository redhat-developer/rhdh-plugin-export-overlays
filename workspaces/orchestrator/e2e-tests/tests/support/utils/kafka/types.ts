// Kafka deployment types for the orchestrator workspace. Workspace-local
// because the published @red-hat-developer-hub/e2e-test-utils package does not
// expose Kafka helpers.
export interface KafkaDeploymentOptions {
  releaseName?: string;
  imageRepository?: string;
  imageTag?: string;
  imageDigest?: string;
  plainPort?: number;
  tlsPort?: number;
  controllerPort?: number;
}

export interface KafkaDeploymentConfig {
  namespace: string;
  releaseName: string;
  imageRepository: string;
  imageTag: string;
  imageDigest: string;
  plainPort: number;
  tlsPort: number;
  controllerPort: number;
}
