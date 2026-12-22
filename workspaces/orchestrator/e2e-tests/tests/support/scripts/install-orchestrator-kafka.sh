#!/usr/bin/env bash
#
# Install a Strimzi 1.4.0 Kafka cluster (Java 25 + PQC) for orchestrator Run as Event e2e.
# Prints the TLS bootstrap server on stdout (e.g. my-cluster-kafka-bootstrap:9093).
# Logs go to stderr.
#
# This installs Strimzi 1.4.0 directly from the GitHub release YAML (not OLM)
# because OLM's "stable" channel gives 0.51.0 (Java 17, no PQC) and the
# strimzi-1.x channel CSV gets stuck in Pending due to v1beta2→v1 CRD migration.
#
# Environment:
#   KAFKA_NAMESPACE           Target namespace (default: current oc project, else orchestrator)
#   KAFKA_CLUSTER_NAME        Kafka CR name (default: my-cluster)
#   KAFKA_WAIT_TIMEOUT        Kafka Ready wait seconds (default: 600)
#   KAFKA_OPERATOR_WAIT_TIMEOUT  Operator Ready wait seconds (default: 300)
#   STRIMZI_VERSION           Strimzi release version (default: 1.4.0)
#
set -euo pipefail

KAFKA_NS="${KAFKA_NAMESPACE:-$(oc project -q 2>/dev/null || echo orchestrator)}"
CLUSTER_NAME="${KAFKA_CLUSTER_NAME:-my-cluster}"
WAIT_TIMEOUT="${KAFKA_WAIT_TIMEOUT:-600}"
OPERATOR_WAIT_TIMEOUT="${KAFKA_OPERATOR_WAIT_TIMEOUT:-300}"
STRIMZI_VERSION="${STRIMZI_VERSION:-1.4.0}"
BOOTSTRAP="${CLUSTER_NAME}-kafka-bootstrap:9093"
STRIMZI_BASE_URL="https://github.com/strimzi/strimzi-kafka-operator/releases/download/${STRIMZI_VERSION}"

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

download_and_install() {
  local yaml_url="${1}"
  local yaml_file="/tmp/strimzi-$(basename "${yaml_url}")"

  if [[ ! -s "${yaml_file}" ]] || [[ "${yaml_file}" -ot "${0}" ]]; then
    log "Downloading ${yaml_url}"
    curl -sL "${yaml_url}" -o "${yaml_file}"
    if [[ ! -s "${yaml_file}" ]] || grep -q "Not Found" "${yaml_file}"; then
      log "Failed to download ${yaml_url}"
      return 1
    fi
  fi

  # The release YAML uses namespace "myproject" — patch it to our namespace
  log "Applying ${yaml_file} (patching namespace to ${KAFKA_NS})"
  sed "s/namespace: myproject/namespace: ${KAFKA_NS}/g; s/myproject/${KAFKA_NS}/g" "${yaml_file}" | oc apply -f - 2>&1 | while read -r line; do
    log "  ${line}"
  done
}

install_crds() {
  if oc get crd kafkas.kafka.strimzi.io &>/dev/null; then
    log "Strimzi CRDs already present"
    return 0
  fi
  log "Installing Strimzi ${STRIMZI_VERSION} CRDs"
  download_and_install "${STRIMZI_BASE_URL}/strimzi-crds-${STRIMZI_VERSION}.yaml"
}

install_operator() {
  if oc get deploy strimzi-cluster-operator -n "${KAFKA_NS}" &>/dev/null; then
    log "Strimzi operator already deployed"
    return 0
  fi
  log "Installing Strimzi ${STRIMZI_VERSION} operator"
  download_and_install "${STRIMZI_BASE_URL}/strimzi-cluster-operator-${STRIMZI_VERSION}.yaml"

  # Wait for operator to be Ready
  local elapsed=0 interval=5
  while [[ "${elapsed}" -lt "${OPERATOR_WAIT_TIMEOUT}" ]]; do
    if oc get deploy strimzi-cluster-operator -n "${KAFKA_NS}" -o jsonpath='{.status.readyReplicas}' 2>/dev/null | grep -q '^1$'; then
      log "Strimzi operator is Ready"
      return 0
    fi
    log "Waiting for Strimzi operator (elapsed=${elapsed}s)"
    sleep "${interval}"
    elapsed=$((elapsed + interval))
  done
  log "Timed out waiting for Strimzi operator"
  return 1
}

fix_rbac_namespace() {
  # The release YAML binds ServiceAccounts to namespace "myproject" — fix to ours
  log "Fixing RBAC namespace bindings (myproject → ${KAFKA_NS})"
  for rb_name in $(oc get rolebinding -n "${KAFKA_NS}" -o name 2>/dev/null | grep strimzi | cut -d/ -f2); do
    local has_myproject
    has_myproject=$(oc get rolebinding "${rb_name}" -n "${KAFKA_NS}" -o json 2>/dev/null | python3 -c "
import json,sys
data=json.load(sys.stdin)
for s in data.get('subjects',[]):
    if s.get('namespace')=='myproject':
        print('yes')
        break
" 2>/dev/null)
    if [[ "${has_myproject}" == "yes" ]]; then
      local cr_name cr_kind
      cr_name=$(oc get rolebinding "${rb_name}" -n "${KAFKA_NS}" -o jsonpath='{.roleRef.name}' 2>/dev/null)
      cr_kind=$(oc get rolebinding "${rb_name}" -n "${KAFKA_NS}" -o jsonpath='{.roleRef.kind}' 2>/dev/null)
      oc delete rolebinding "${rb_name}" -n "${KAFKA_NS}" 2>/dev/null
      if [[ "${cr_kind}" == "ClusterRole" ]]; then
        oc create rolebinding "${rb_name}" -n "${KAFKA_NS}" \
          --clusterrole="${cr_name}" \
          --serviceaccount="${KAFKA_NS}:strimzi-cluster-operator" 2>/dev/null
      else
        oc create rolebinding "${rb_name}" -n "${KAFKA_NS}" \
          --role="${cr_name}" \
          --serviceaccount="${KAFKA_NS}:strimzi-cluster-operator" 2>/dev/null
      fi
      log "  Fixed ${rb_name}"
    fi
  done

  for crb_name in $(oc get clusterrolebinding -o name 2>/dev/null | grep strimzi | cut -d/ -f2); do
    local has_myproject
    has_myproject=$(oc get clusterrolebinding "${crb_name}" -o json 2>/dev/null | python3 -c "
import json,sys
data=json.load(sys.stdin)
for s in data.get('subjects',[]):
    if s.get('namespace')=='myproject':
        print('yes')
        break
" 2>/dev/null)
    if [[ "${has_myproject}" == "yes" ]]; then
      local cr_name cr_kind
      cr_name=$(oc get clusterrolebinding "${crb_name}" -o jsonpath='{.roleRef.name}' 2>/dev/null)
      cr_kind=$(oc get clusterrolebinding "${crb_name}" -o jsonpath='{.roleRef.kind}' 2>/dev/null)
      oc delete clusterrolebinding "${crb_name}" 2>/dev/null
      if [[ "${cr_kind}" == "ClusterRole" ]]; then
        oc create clusterrolebinding "${crb_name}" \
          --clusterrole="${cr_name}" \
          --serviceaccount="${KAFKA_NS}:strimzi-cluster-operator" 2>/dev/null
      else
        oc create clusterrolebinding "${crb_name}" \
          --role="${cr_name}" \
          --serviceaccount="${KAFKA_NS}:strimzi-cluster-operator" 2>/dev/null
      fi
      log "  Fixed CRB ${crb_name}"
    fi
  done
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

  install_crds
  install_operator
  fix_rbac_namespace
  apply_kafka_cluster
  wait_kafka_ready
  log "Kafka Ready; bootstrap=${BOOTSTRAP}"
  echo "${BOOTSTRAP}"
}

main "$@"
