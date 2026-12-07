// Post-quantum TLS constants for the orchestrator Kafka tests.
// Kafka/PQC helpers deliberately live in this workspace: the published
// @red-hat-developer-hub/e2e-test-utils package does not expose them.
export const TLS_GROUPS = {
  classical: "X25519",
  hybrid: "X25519MLKEM768",
} as const;

export type TlsGroup = (typeof TLS_GROUPS)[keyof typeof TLS_GROUPS];
