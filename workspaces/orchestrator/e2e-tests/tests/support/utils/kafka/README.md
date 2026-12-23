# Kafka via Strimzi 1.4.0 operator (OLM)

The PQC TLS lane deploys Kafka through the **Strimzi 1.4.0 operator**
(Java 25.0.5.1 + OpenSSL 3.5.10, JEP-527 — `X25519MLKEM768` by default).

- `install-orchestrator-kafka.sh` installs via OLM Subscription on the
  `strimzi-1.x` channel (community-operators). CSV: `v1.4.0-0`.
- `clean_old_strimzi()` removes ALL leftover resources from previous
  installs (48 ClusterRoles, 10 CRDs, 4 ClusterRoleBindings, Roles,
  RoleBindings, ServiceAccounts, ConfigMaps) that would otherwise block
  OLM CSV requirements checking on reused clusters. No-op on ephemeral CI.
- `deployment.ts` calls the script and returns the TLS bootstrap
  (`my-cluster-kafka-bootstrap:9093`).
- Image: `quay.io/strimzi/kafka:1.4.0-kafka-4.4.0` — upstream, no custom build.
