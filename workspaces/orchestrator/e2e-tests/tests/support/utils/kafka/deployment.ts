// Deploys the TLS 1.3 / PQC-capable Kafka peer for the orchestrator lane using
// oc/kubectl directly: e2e-test-utils has no Kafka helpers.
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";

import { DEFAULT_KAFKA_CONFIG } from "./constants.js";
import type { KafkaDeploymentConfig, KafkaDeploymentOptions } from "./types.js";

const FAILURE_REASONS = new Set([
  "CrashLoopBackOff",
  "Error",
  "ImagePullBackOff",
  "ErrImagePull",
  "InvalidImageName",
  "CreateContainerConfigError",
  "CreateContainerError",
]);

type Pod = {
  metadata?: { name?: string };
  status?: {
    conditions?: { type?: string; status?: string }[];
    containerStatuses?: {
      name?: string;
      state?: { waiting?: { reason?: string } };
    }[];
  };
};

function runCli(
  command: string,
  args: string[],
  options: { input?: string; timeoutMs?: number } = {},
): string {
  return execFileSync(command, args, {
    encoding: "utf-8",
    input: options.input,
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isReady(pod: Pod): boolean {
  return (
    pod.status?.conditions?.some(
      (c) => c.type === "Ready" && c.status === "True",
    ) ?? false
  );
}

/**
 * Between Run as Event retries. The plugin leaves its Kafka alert in the DOM
 * after the broker returns, so a UI locator cannot tell a reconnect from a
 * stale alert; pod readiness can.
 */
export async function waitForKafkaPeerReady(
  namespace: string,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const out = runCli("oc", [
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
        // Strimzi operator labels pods with strimzi.io/cluster; plain uses kafka-pq
        "strimzi.io/cluster",
        "-o",
        "json",
      ]);
      const pods = (JSON.parse(out || "{}").items ?? []) as Pod[];
      if (pods.length > 0 && pods.every(isReady)) {
        console.warn(
          `[KafkaDeployment] Kafka peer is reachable again in ${namespace}`,
        );
        return;
      }
    } catch (err) {
      console.warn(`[KafkaDeployment] peer check failed, retrying: ${err}`);
    }
    await sleep(5_000);
  }

  throw new Error(
    `[KafkaDeployment] Kafka peer in ${namespace} is not ready within ${timeoutMs}ms`,
  );
}

export class KafkaDeployment {
  public deploymentConfig: KafkaDeploymentConfig;
  public bootstrapUrl = "";

  constructor(options: KafkaDeploymentOptions = {}) {
    this.deploymentConfig = this._buildDeploymentConfig(options);
  }

  async deploy(namespace: string): Promise<void> {
    this.deploymentConfig.namespace = namespace;
    console.warn(
      `[KafkaDeployment] Starting Kafka deployment in ${namespace}...`,
    );

    this._createNamespaceIfNotExists(namespace);

    // Prefer Strimzi operator path (Strimzi 1.4.0+ with Java 25 PQC) when available;
    // fall back to plain Deployment with custom image (legacy, no operator).
    const useOperator = process.env.KAFKA_USE_OPERATOR !== "false";
    if (useOperator) {
      const kafkaBootstrap = this._deployViaOperator(namespace);
      this.bootstrapUrl = kafkaBootstrap;
      console.warn(`[KafkaDeployment] Kafka TLS ready at ${this.bootstrapUrl} (via Strimzi operator)`);
      return;
    }

    this._applyManifests();
    await this.waitUntilReady();
    this._waitForRollout();
    this.bootstrapUrl = this.getTlsServiceUrl();
    console.warn(`[KafkaDeployment] Kafka TLS ready at ${this.bootstrapUrl}`);
  }

  getTlsServiceUrl(): string {
    const { releaseName, namespace, tlsPort } = this.deploymentConfig;
    return `${releaseName}.${namespace}.svc.cluster.local:${tlsPort}`;
  }

  getPlainServiceUrl(): string {
    const { releaseName, namespace, plainPort } = this.deploymentConfig;
    return `${releaseName}.${namespace}.svc.cluster.local:${plainPort}`;
  }

  async waitUntilReady(timeout = 300, pollIntervalMs = 5_000): Promise<void> {
    if (process.env.KAFKA_USE_OPERATOR !== "false") return;
    const { namespace, releaseName } = this.deploymentConfig;
    const labelSelector = `app.kubernetes.io/name=kafka-pq,app.kubernetes.io/instance=${releaseName}`;
    const deadline = Date.now() + timeout * 1000;

    console.warn(`[KafkaDeployment] Waiting for Kafka pods in ${namespace}...`);

    while (Date.now() < deadline) {
      const pods = this._listPods(namespace, labelSelector);
      if (pods.length === 0) {
        await sleep(pollIntervalMs);
        continue;
      }

      for (const pod of pods) {
        this._failOnPodError(pod, namespace);
      }

      if (pods.every((pod) => isReady(pod))) {
        console.warn(
          `[KafkaDeployment] All ${pods.length} pod(s) ready in ${namespace}`,
        );
        return;
      }

      await sleep(pollIntervalMs);
    }

    console.error(
      `[KafkaDeployment] Timed out after ${timeout}s waiting for Kafka pods`,
    );
    this._dumpTimeoutDiagnostics(namespace, labelSelector);
    throw new Error(
      `[KafkaDeployment] Timed out waiting for Kafka pods in ${namespace}`,
    );
  }

  /**
   * A pod-template change (for example an added KAFKA_OPTS) rolls the broker
   * with the old pod still Ready, so the Service can keep routing to the
   * pre-change listener after `waitUntilReady`. Wait for the old replica to
   * terminate before the suite talks to the peer.
   */
  private _waitForRollout(timeoutSeconds = 180): void {
    // Operator path has no Deployment named releaseName — skip.
    if (process.env.KAFKA_USE_OPERATOR !== "false") return;
    const { namespace, releaseName } = this.deploymentConfig;
    try {
      runCli(
        "kubectl",
        [
          "rollout",
          "status",
          `deployment/${releaseName}`,
          "-n",
          namespace,
          `--timeout=${timeoutSeconds}s`,
        ],
        { timeoutMs: (timeoutSeconds + 20) * 1_000 },
      );
    } catch (err) {
      this._dumpTimeoutDiagnostics(
        namespace,
        `app.kubernetes.io/name=kafka-pq,app.kubernetes.io/instance=${releaseName}`,
      );
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  /** Empty when the lookup itself failed: the caller keeps polling. */
  private _listPods(namespace: string, labelSelector: string): Pod[] {
    try {
      const out = runCli("oc", [
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
        labelSelector,
        "-o",
        "json",
      ]);
      return (JSON.parse(out || "{}").items ?? []) as Pod[];
    } catch (err) {
      console.warn(`[KafkaDeployment] oc get pods failed, retrying: ${err}`);
      return [];
    }
  }

  private _failOnPodError(pod: Pod, namespace: string): void {
    const failure = this._checkPodFailure(pod);
    if (!failure) {
      return;
    }

    const podName = pod.metadata?.name ?? "unknown";
    console.error(`[KafkaDeployment] Pod ${podName} failed: ${failure.reason}`);
    try {
      console.error(
        runCli("oc", [
          "logs",
          podName,
          "-n",
          namespace,
          ...(failure.container ? ["-c", failure.container] : []),
          "--tail=100",
        ]),
      );
    } catch {
      // Ignore log fetch errors
    }
    throw new Error(`Pod ${podName} failed: ${failure.reason}`);
  }

  private _dumpTimeoutDiagnostics(
    namespace: string,
    labelSelector: string,
  ): void {
    try {
      console.error(
        runCli("oc", [
          "get",
          "pods",
          "-n",
          namespace,
          "-l",
          labelSelector,
          "-o",
          "wide",
        ]),
      );
      console.error(
        runCli("oc", [
          "logs",
          "-n",
          namespace,
          "-l",
          labelSelector,
          "--all-containers",
          "--tail=100",
        ]),
      );
    } catch {
      // Ignore diagnostics errors
    }
  }

  teardown(): void {
    const { namespace, releaseName } = this.deploymentConfig;
    console.warn(
      `[KafkaDeployment] Tearing down Kafka ${releaseName} in ${namespace}...`,
    );
    try {
      runCli("kubectl", [
        "delete",
        "deployment,svc",
        "-l",
        `app.kubernetes.io/instance=${releaseName}`,
        "-n",
        namespace,
        "--ignore-not-found=true",
      ]);
    } catch (err) {
      console.warn(`[KafkaDeployment] teardown failed: ${err}`);
    }
  }

  private _buildDeploymentConfig(
    options: KafkaDeploymentOptions,
  ): KafkaDeploymentConfig {
    return {
      namespace: "",
      releaseName: options.releaseName ?? DEFAULT_KAFKA_CONFIG.releaseName,
      imageRepository:
        options.imageRepository ?? DEFAULT_KAFKA_CONFIG.imageRepository,
      imageTag: options.imageTag ?? DEFAULT_KAFKA_CONFIG.imageTag,
      imageDigest: options.imageDigest ?? DEFAULT_KAFKA_CONFIG.imageDigest,
      plainPort: options.plainPort ?? DEFAULT_KAFKA_CONFIG.plainPort,
      tlsPort: options.tlsPort ?? DEFAULT_KAFKA_CONFIG.tlsPort,
      controllerPort:
        options.controllerPort ?? DEFAULT_KAFKA_CONFIG.controllerPort,
    };
  }

  private _deployViaOperator(namespace: string): string {
    const script = join(import.meta.dirname, "../../scripts/install-orchestrator-kafka.sh");
    console.warn(`[KafkaDeployment] Installing Kafka via Strimzi operator (script: ${script})...`);
    const result = spawnSync("bash", [script], {
      encoding: "utf-8",
      timeout: 1_800_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, KAFKA_NAMESPACE: namespace },
    });
    if (result.stderr) console.warn(result.stderr.trimEnd());
    if (result.error) throw new Error(`install-orchestrator-kafka.sh failed: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`install-orchestrator-kafka.sh exited ${result.status}: ${result.stderr || result.stdout}`);
    const bootstrap = result.stdout.trim().split("\n").filter(Boolean).pop()?.trim();
    if (!bootstrap?.includes(":")) throw new Error(`install script did not return bootstrap: ${result.stdout}`);
    return bootstrap;
  }

  private _createNamespaceIfNotExists(namespace: string): void {
    if (!namespace?.trim()) throw new Error("Namespace is required");
    try {
      runCli("oc", ["get", "namespace", namespace]);
      console.warn(`✓ Namespace ${namespace} already exists`);
    } catch {
      runCli("oc", ["create", "namespace", namespace]);
      console.warn(`✓ Created namespace ${namespace}`);
    }
  }

  private _checkPodFailure(
    pod: Pod,
  ): { reason: string; container?: string } | null {
    for (const cs of pod.status?.containerStatuses || []) {
      const reason = cs.state?.waiting?.reason;
      if (reason && FAILURE_REASONS.has(reason)) {
        return { reason, container: cs.name };
      }
    }
    return null;
  }

  private _applyManifests(): void {
    const cfg = this.deploymentConfig;
    const image = cfg.imageDigest
      ? `${cfg.imageRepository}@${cfg.imageDigest}`
      : `${cfg.imageRepository}:${cfg.imageTag}`;
    const manifest = `
apiVersion: v1
kind: Service
metadata:
  name: ${cfg.releaseName}
  namespace: ${cfg.namespace}
  labels:
    app.kubernetes.io/name: kafka-pq
    app.kubernetes.io/instance: ${cfg.releaseName}
spec:
  type: ClusterIP
  selector:
    app.kubernetes.io/name: kafka-pq
    app.kubernetes.io/instance: ${cfg.releaseName}
  ports:
    - name: plain
      port: ${cfg.plainPort}
      targetPort: 9092
    - name: tls
      port: ${cfg.tlsPort}
      targetPort: 9093
    - name: controller
      port: ${cfg.controllerPort}
      targetPort: 9094
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${cfg.releaseName}
  namespace: ${cfg.namespace}
  labels:
    app.kubernetes.io/name: kafka-pq
    app.kubernetes.io/instance: ${cfg.releaseName}
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: kafka-pq
      app.kubernetes.io/instance: ${cfg.releaseName}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: kafka-pq
        app.kubernetes.io/instance: ${cfg.releaseName}
    spec:
      containers:
        - name: kafka
          image: ${image}
          imagePullPolicy: IfNotPresent
          ports:
            - name: plain
              containerPort: 9092
            - name: tls
              containerPort: 9093
            - name: controller
              containerPort: 9094
          # openssl checks the handshake, not just an open port, so a broken
          # keystore or PQC config fails at deploy time instead of mid-lane. No
          # bash and no /dev/tcp: the host:port colon form is a file path, which
          # is what made kubelet restart Kafka in Prow.
          readinessProbe:
            exec:
              command:
                - openssl
                - s_client
                - -connect
                - 127.0.0.1:9093
            initialDelaySeconds: 15
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 12
          livenessProbe:
            tcpSocket:
              port: 9092
            initialDelaySeconds: 60
            periodSeconds: 30
            timeoutSeconds: 5
            failureThreshold: 5
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop: ["ALL"]
            runAsNonRoot: true
          env:
            - name: KAFKA_NODE_ID
              value: "1"
            # Restrict the broker's JSSE group list to the hybrid group, so
            # every successful TLS connection - including the plugin's own
            # Kafka socket - negotiated hybrid ML-KEM. A classical-only client
            # now fails the handshake instead of silently falling back.
            # Java property is case-sensitive and comma-separated; lowercase
            # "x25519_mlkem768" or colon separators break the broker.
            # Set here rather than in the image: no rebuild or digest bump.
            - name: KAFKA_OPTS
              value: "-Djdk.tls.namedGroups=X25519MLKEM768"
          resources:
            requests:
              cpu: 100m
              memory: 512Mi
            limits:
              cpu: 1000m
              memory: 2Gi
`;

    runCli("kubectl", ["apply", "-f", "-"], { input: manifest });
  }
}
