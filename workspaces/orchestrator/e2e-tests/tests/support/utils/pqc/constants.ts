// Post-Quantum TLS constants for the orchestrator Kafka tests. Mirrors
// @red-hat-developer-hub/e2e-test-utils/pqc (PR #205); 2.2.9 has no ./pqc
// export yet, so the workspace keeps its own copy until the release lands.
export const TLS_GROUPS = {
  classical: "X25519",
  hybrid: "X25519MLKEM768",
} as const;

export type TlsGroup = (typeof TLS_GROUPS)[keyof typeof TLS_GROUPS];
