# Kafka via Strimzi 1.4.0 operator

The PQC TLS lane deploys Kafka through the **Strimzi 1.4.0 operator**
(Java 25.0.5.1 + OpenSSL 3.5.10, JEP-527 — `X25519MLKEM768` by default).

- `install-orchestrator-kafka.sh` installs the operator directly from the
  GitHub release YAML (not OLM — see script header for why OLM fails on 4.29).
- `deployment.ts` calls the script and returns the TLS bootstrap
  (`my-cluster-kafka-bootstrap:9093`).
- Image: `quay.io/strimzi/kafka:1.4.0-kafka-4.4.0` — upstream, no custom build.
