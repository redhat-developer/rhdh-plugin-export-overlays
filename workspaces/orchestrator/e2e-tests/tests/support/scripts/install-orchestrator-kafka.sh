#!/usr/bin/env bash
#
# Install a Strimzi 1.4.0 Kafka cluster (Java 25 + PQC) for orchestrator Run as Event e2e.
# Prints the TLS bootstrap server on stdout (e.g. my-cluster-kafka-bootstrap:9093).
# Logs go to stderr.
#
# Installs via OLM (OperatorGroup + Subscription on strimzi-1.x channel).
# On ephemeral CI clusters this is clean — no stale CRDs from older operators.
# On reused local clusters we clean old Strimzi CRDs first (v1beta2 storedVersions
# blocks the v1-only CRDs from 1.4.0).
#
# Environment:
#   KAFKA_NAMESPACE           Target namespace (default: current oc project, else orchestrator)
#   KAFKA_CLUSTER_NAME        Kafka CR name (default: my-cluster)
#   KAFKA_WAIT_TIMEOUT        Kafka Ready wait seconds (default: 600)
#   KAFKA_OPERATOR_WAIT_TIMEOUT  Subscription/CSV wait seconds (default: 900)
#
set -euo pipefail

KAFKA_NS="${KAFKA_NAMESPACE:-$(oc project -q 2>/dev/null || echo orchestrator)}"
CLUSTER_NAME="${KAFKA_CLUSTER_NAME:-my-cluster}"
WAIT_TIMEOUT="${KAFKA_WAIT_TIMEOUT:-600}"
OPERATOR_WAIT_TIMEOUT="${KAFKA_OPERATOR_WAIT_TIMEOUT:-900}"
BOOTSTRAP="${CLUSTER_NAME}-kafka-bootstrap:9093"

log() {
  echo "[install-orchestrator-kafka] $*" >&2
}

kafka_ready() {
  local phase
  phase="$(oc get kafka "${CLUSTER_NAME}" -n "${KAFKA_NS}" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)"
  [[ "${phase}" == "True" ]]
}

ensure_namespace() {
  oc get ns "${KAFKA_NS}" &>/dev/null || oc create ns "${KAFKA_NS}"
  log "Namespace: ${KAFKA_NS}"
}

ensure_operator_group() {
  if oc get operatorgroup -n "${KAFKA_NS}" --no-headers 2>/dev/null | grep -q .; then
    log "OperatorGroup already present in ${KAFKA_NS}"
    return 0
  fi
  log "Creating OperatorGroup in ${KAFKA_NS}"
  oc apply -f - <<EOF
apiVersion: operators.coreos.com/v1
kind: OperatorGroup
metadata:
  name: streams-kafka
  namespace: ${KAFKA_NS}
spec:
  targetNamespaces:
    - ${KAFKA_NS}
EOF
}

# Clean old Strimzi CRDs that block 1.4.0 (v1beta2 storedVersions conflict).
# On ephemeral CI clusters this is a no-op — CRDs don't exist yet.
clean_old_crds() {
  local crds
  crds=$(oc get crd -o name 2>/dev/null | grep strimzi || true)
  if [[ -n "${crds}" ]]; then
    log "Removing old Strimzi CRDs (v1beta2 storedVersions blocks v1-only from 1.4.0)"
    echo "${crds}" | xargs -I{} oc delete {} 2>/dev/null || true
    sleep 5
  else
    log "No old Strimzi CRDs (clean cluster)"
  fi
}

operator_csv_succeeded() {
  oc get csv -n "${KAFKA_NS}" -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.phase}{"\n"}{end}' 2>/dev/null \
    | awk -F'\t' '$1 ~ /strimzi-cluster-operator\.v1\.4/ && $2 == "Succeeded" { found = 1; exit } END { exit !found }'
}

operator_deploy_ready() {
  oc get deploy strimzi-cluster-operator -n "${KAFKA_NS}" -o jsonpath='{.status.readyReplicas}' 2>/dev/null | grep -q '^1$'
}

ensure_subscription() {
  # Delete old subscription if on wrong channel
  local existing_channel
  existing_channel=$(oc get subscription strimzi-kafka-operator -n "${KAFKA_NS}" -o jsonpath='{.spec.channel}' 2>/dev/null || true)
  if [[ -n "${existing_channel}" && "${existing_channel}" != "strimzi-1.x" ]]; then
    log "Deleting old subscription on channel '${existing_channel}'"
    oc delete subscription strimzi-kafka-operator -n "${KAFKA_NS}" 2>/dev/null || true
  fi

  if oc get subscription strimzi-kafka-operator -n "${KAFKA_NS}" &>/dev/null; then
    log "OLM Subscription strimzi-kafka-operator already exists"
  else
    log "Creating OLM Subscription strimzi-kafka-operator on strimzi-1.x channel"
    oc apply -f - <<EOF
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata:
  name: strimzi-kafka-operator
  namespace: ${KAFKA_NS}
spec:
  channel: strimzi-1.x
  name: strimzi-kafka-operator
  source: community-operators
  sourceNamespace: openshift-marketplace
  installPlanApproval: Automatic
EOF
  fi

  log "Waiting for Strimzi 1.4.0 operator CSV Succeeded + Deployment Ready"
  local elapsed=0 interval=10
  while [[ "${elapsed}" -lt "${OPERATOR_WAIT_TIMEOUT}" ]]; do
    if operator_csv_succeeded && operator_deploy_ready; then
      log "Strimzi 1.4.0 operator CSV Succeeded and Deployment Ready"
      return 0
    fi
    log "Waiting... (elapsed=${elapsed}s)"
    sleep "${interval}"
    elapsed=$((elapsed + interval))
  done
  log "Timed out waiting for Strimzi 1.4.0 operator (${OPERATOR_WAIT_TIMEOUT}s)"
  oc get csv,subscription,deploy -n "${KAFKA_NS}" >&2 || true
  return 1
}

apply_kafka_cluster() {
  if kafka_ready; then
    log "Kafka/${CLUSTER_NAME} already Ready"
    return 0
  fi

  log "Applying Kafka/${CLUSTER_NAME} with 1 broker + 1 controller (RF=1) — PQC TLS 1.3 hybrid-only via Java 25"
  oc apply -n "${KAFKA_NS}" -f - <<EOF
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: ${CLUSTER_NAME}
  annotations:
    strimzi.io/node-pools: enabled
    strimzi.io/kraft: enabled
spec:
  kafka:
    version: "4.4.0"
    metadataVersion: "4.4"
    config:
      offsets.topic.replication.factor: 1
      transaction.state.log.replication.factor: 1
      transaction.state.log.min.isr: 1
      default.replication.factor: 1
      min.insync.replicas: 1
      ssl.protocol: TLSv1.3
      ssl.enabled.protocols: TLSv1.3
    listeners:
      - name: plain
        port: 9092
        type: internal
        tls: false
      - name: tls
        port: 9093
        type: internal
        tls: true
        configuration:
          ssl.protocol: TLSv1.3
          ssl.enabled.protocols: TLSv1.3
    jvmOptions:
      javaSystemProperties:
        - name: jdk.tls.namedGroups
          value: X25519MLKEM768
  entityOperator:
    topicOperator: {}
    userOperator: {}
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: broker
  labels:
    strimzi.io/cluster: ${CLUSTER_NAME}
spec:
  replicas: 1
  roles:
    - broker
  storage:
    type: jbod
    volumes:
      - id: 0
        type: ephemeral
---
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: controller
  labels:
    strimzi.io/cluster: ${CLUSTER_NAME}
spec:
  replicas: 1
  roles:
    - controller
  storage:
    type: jbod
    volumes:
      - id: 0
        type: ephemeral
        kraftMetadata: shared
EOF
}

wait_kafka_ready() {
  log "Waiting for Kafka/${CLUSTER_NAME} Ready (timeout ${WAIT_TIMEOUT}s)"
  if oc wait -n "${KAFKA_NS}" "kafka/${CLUSTER_NAME}" --for=condition=Ready --timeout="${WAIT_TIMEOUT}s"; then
    return 0
  fi
  log "Timed out waiting for Kafka Ready"
  oc get kafka,kafkanodepool,pods -n "${KAFKA_NS}" -l "strimzi.io/cluster=${CLUSTER_NAME}" >&2 || true
  return 1
}

main() {
  ensure_namespace

  if kafka_ready; then
    log "Kafka already Ready; bootstrap=${BOOTSTRAP}"
    echo "${BOOTSTRAP}"
    return 0
  fi

  clean_old_crds
  ensure_operator_group
  ensure_subscription
  apply_kafka_cluster
  wait_kafka_ready
  log "Kafka Ready; bootstrap=${BOOTSTRAP}"
  echo "${BOOTSTRAP}"
}

main "$@"
