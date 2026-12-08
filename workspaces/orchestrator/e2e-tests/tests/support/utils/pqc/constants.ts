// Mirrors @red-hat-developer-hub/e2e-test-utils/pqc (PR #205), which 2.2.9 does
// not export yet.
export const TLS_GROUPS = {
  classical: "X25519",
  hybrid: "X25519MLKEM768",
} as const;

export type TlsGroup = (typeof TLS_GROUPS)[keyof typeof TLS_GROUPS];
