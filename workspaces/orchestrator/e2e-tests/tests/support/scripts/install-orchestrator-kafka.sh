#!/usr/bin/env bash
#
# Install a Strimzi Kafka cluster (Java 25 + PQC) for orchestrator Run as Event e2e.
# Prints the TLS bootstrap server on stdout (e.g. my-cluster-kafka-bootstrap:9093).
# Logs go to stderr.
#
# Installs via OLM (OperatorGroup + Subscription).
# On ephemeral CI clusters this is clean. On reused local clusters,
# clean_old_strimzi() removes ALL leftover resources from previous installs
# (48 ClusterRoles, 10 CRDs, RoleBindings, ServiceAccounts, etc.) that
# otherwise block OLM CSV requirements checking.
#
# TODO: switch to stable AMQ Streams (registry.redhat.io) when 2.9+ ships
# with Java 25. The channel and versions below track the community Strimzi
# release that first included PQC (JEP-527 backport).
#
# Environment:
#   KAFKA_NAMESPACE           Target namespace (default: current oc project, else orchestrator)
#   KAFKA_CLUSTER_NAME        Kafka CR name (default: my-cluster)
#   KAFKA_WAIT_TIMEOUT        Kafka Ready wait seconds (default: 600)
#   KAFKA_OPERATOR_WAIT_TIMEOUT  Subscription/CSV wait seconds (default: 900)
#   STRIMZI_CHANNEL           OLM channel (default: strimzi-1.x)
#   KAFKA_VERSION             Kafka broker version (default: 4.4.0)
#
set -euo pipefail

KAFKA_NS="${KAFKA_NAMESPACE:-$(oc project -q 2>/dev/null || echo orchestrator)}"
CLUSTER_NAME="${KAFKA_CLUSTER_NAME:-my-cluster}"
WAIT_TIMEOUT="${KAFKA_WAIT_TIMEOUT:-600}"
OPERATOR_WAIT_TIMEOUT="${KAFKA_OPERATOR_WAIT_TIMEOUT:-900}"
# TODO: move to "stable" channel when AMQ Streams 2.9+ has Java 25.
STRIMZI_CHANNEL="${STRIMZI_CHANNEL:-strimzi-1.x}"
# TODO: bump when newer Strimzi/Kafka versions ship with PQC.
KAFKA_VERSION="${KAFKA_VERSION:-4.4.0}"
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

# Remove ALL Strimzi resources from previous installs (OLM or direct YAML).
# On ephemeral CI clusters this is a no-op. On reused local clusters,
# leftover ClusterRoles/CRDs/RoleBindings from earlier installs block
# the new OLM CSV requirements check (CSV stays Pending forever).
clean_old_strimzi() {
  local cleaned=0

  # OLM resources (delete Subscription first so OLM stops reconciling)
  oc delete subscription strimzi-kafka-operator -n "${KAFKA_NS}" --ignore-not-found 2>/dev/null && cleaned=$((cleaned+1))
  oc delete installplan -n "${KAFKA_NS}" -l operators.coreos.com/strimzi-kafka-operator --ignore-not-found 2>/dev/null && cleaned=$((cleaned+1))

  # CSVs (all strimzi versions)
  local csvs
  csvs=$(oc get csv -n "${KAFKA_NS}" -o name 2>/dev/null | grep strimzi || true)
  if [[ -n "${csvs}" ]]; then
    echo "${csvs}" | xargs -I{} oc delete {} -n "${KAFKA_NS}" 2>/dev/null
    cleaned=$((cleaned+1))
  fi

  # Deployments (both OLM-named and direct-YAML-named)
  oc delete deploy strimzi-cluster-operator -n "${KAFKA_NS}" --ignore-not-found 2>/dev/null && cleaned=$((cleaned+1))
  # Clean all strimzi operator deployments regardless of naming convention
  # (OLM names them with version suffix, direct YAML without)
  local deployments
  deployments=$(oc get deploy -n "${KAFKA_NS}" -o name 2>/dev/null | grep strimzi-cluster-operator || true)
  if [[ -n "${deployments}" ]]; then
    echo "${deployments}" | xargs -I{} oc delete {} -n "${KAFKA_NS}" 2>/dev/null
    cleaned=$((cleaned+1))
  fi

  # CRDs (10 resources)
  local crds
  crds=$(oc get crd -o name 2>/dev/null | grep strimzi || true)
  if [[ -n "${crds}" ]]; then
    echo "${crds}" | xargs -I{} oc delete {} --wait=false 2>/dev/null
    cleaned=$((cleaned+1))
  fi

  # ClusterRoles (48 resources: CRD admin/view/edit + operator roles)
  local crs
  crs=$(oc get clusterrole -o name 2>/dev/null | grep strimzi || true)
  if [[ -n "${crs}" ]]; then
    echo "${crs}" | xargs -I{} oc delete {} 2>/dev/null
    cleaned=$((cleaned+1))
  fi

  # ClusterRoleBindings (4 resources)
  local crbs
  crbs=$(oc get clusterrolebinding -o name 2>/dev/null | grep strimzi || true)
  if [[ -n "${crbs}" ]]; then
    echo "${crbs}" | xargs -I{} oc delete {} 2>/dev/null
    cleaned=$((cleaned+1))
  fi

  # Namespace-scoped: ServiceAccounts, Roles, RoleBindings, ConfigMaps
  oc delete sa strimzi-cluster-operator -n "${KAFKA_NS}" --ignore-not-found 2>/dev/null && cleaned=$((cleaned+1))

  local sas
  sas=$(oc get sa -n "${KAFKA_NS}" -o name 2>/dev/null | grep strimzi || true)
  if [[ -n "${sas}" ]]; then
    echo "${sas}" | xargs -I{} oc delete {} -n "${KAFKA_NS}" 2>/dev/null
    cleaned=$((cleaned+1))
  fi

  local roles
  roles=$(oc get role -n "${KAFKA_NS}" -o name 2>/dev/null | grep strimzi || true)
  if [[ -n "${roles}" ]]; then
    echo "${roles}" | xargs -I{} oc delete {} -n "${KAFKA_NS}" 2>/dev/null
    cleaned=$((cleaned+1))
  fi

  local rbs
  rbs=$(oc get rolebinding -n "${KAFKA_NS}" -o name 2>/dev/null | grep strimzi || true)
  if [[ -n "${rbs}" ]]; then
    echo "${rbs}" | xargs -I{} oc delete {} -n "${KAFKA_NS}" 2>/dev/null
    cleaned=$((cleaned+1))
  fi

  oc delete cm strimzi-cluster-operator -n "${KAFKA_NS}" --ignore-not-found 2>/dev/null && cleaned=$((cleaned+1))

  if [[ "${cleaned}" -gt 0 ]]; then
    log "Cleaned ${cleaned} resource types from previous Strimzi installs"
    sleep 5
  else
    log "No previous Strimzi resources found (clean cluster)"
  fi
}

ensure_operator_group() {
  if [[ -n "$(oc get operatorgroup -n "${KAFKA_NS}" --no-headers 2>/dev/null)" ]]; then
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

operator_csv_succeeded() {
  oc get csv -n "${KAFKA_NS}" -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.phase}{"\n"}{end}' 2>/dev/null \
    | awk -F'\t' '$1 ~ /strimzi-cluster-operator/ && $2 == "Succeeded" { found = 1; exit } END { exit !found }'
}

operator_deploy_ready() {
  local ready
  ready=$(oc get deploy -n "${KAFKA_NS}" -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.readyReplicas}{"\n"}{end}' 2>/dev/null \
    | awk -F'\t' '$1 ~ /strimzi-cluster-operator/ && ($2+0) >= 1 { print "yes"; exit }')
  [[ "${ready}" == "yes" ]]
}

ensure_subscription() {
  if oc get subscription strimzi-kafka-operator -n "${KAFKA_NS}" &>/dev/null; then
    log "OLM Subscription strimzi-kafka-operator already exists"
  else
    log "Creating OLM Subscription strimzi-kafka-operator on ${STRIMZI_CHANNEL} channel"
    oc apply -f - <<EOF
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata:
  name: strimzi-kafka-operator
  namespace: ${KAFKA_NS}
spec:
  channel: ${STRIMZI_CHANNEL}
  name: strimzi-kafka-operator
  source: community-operators
  sourceNamespace: openshift-marketplace
  installPlanApproval: Automatic
EOF
  fi

  log "Waiting for Strimzi operator (channel=${STRIMZI_CHANNEL}) CSV Succeeded + Deployment Ready"
  local elapsed=0 interval=10
  while [[ "${elapsed}" -lt "${OPERATOR_WAIT_TIMEOUT}" ]]; do
    if operator_csv_succeeded && operator_deploy_ready; then
      log "Strimzi operator CSV Succeeded and Deployment Ready"
      return 0
    fi
    log "Waiting... (elapsed=${elapsed}s)"
    sleep "${interval}"
    elapsed=$((elapsed + interval))
  done
  log "Timed out waiting for Strimzi operator (${OPERATOR_WAIT_TIMEOUT}s)"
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
    version: "${KAFKA_VERSION}"
    # TODO: metadataVersion must be major.minor format (e.g. 4.4, not 4.4.0)
    metadataVersion: "${KAFKA_VERSION%.*}"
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

  clean_old_strimzi
  ensure_operator_group
  ensure_subscription
  apply_kafka_cluster
  wait_kafka_ready
  log "Kafka Ready; bootstrap=${BOOTSTRAP}"
  echo "${BOOTSTRAP}"
}

main "$@"
