# Kafka via Strimzi operator (OLM)

The PQC TLS lane deploys Kafka through the **Strimzi operator**
(Java 25 + OpenSSL 3.5, JEP-527 — `X25519MLKEM768` by default).

- `install-orchestrator-kafka.sh` installs via OLM Subscription.
  Channel and Kafka version are configurable via `STRIMZI_CHANNEL` and
  `KAFKA_VERSION` env vars — **TODO** switch to stable AMQ Streams
  (`registry.redhat.io`) when 2.9+ ships with Java 25.
- `clean_old_strimzi()` removes ALL leftover resources from previous
  installs (48 ClusterRoles, 10 CRDs, 4 ClusterRoleBindings, Roles,
  RoleBindings, ServiceAccounts, ConfigMaps) that would otherwise block
  OLM CSV requirements checking on reused clusters. No-op on ephemeral CI.
- `deployment.ts` calls the script and returns the TLS bootstrap
  (`my-cluster-kafka-bootstrap:9093`).
- Image: determined by the operator (upstream, no custom build).
