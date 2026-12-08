// Deploys the TLS 1.3 / PQC-capable Kafka broker used by the orchestrator
// "Run as Event" tests. Talks to the cluster through oc/kubectl directly
// instead of the utils KubernetesClientHelper/zx helpers. Workspace-local
// because the published @red-hat-developer-hub/e2e-test-utils package does not
// expose Kafka helpers.
import { execFileSync } from "node:child_process";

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
 * Kafka UBI 10.2 helper for Post-Quantum (PQC) TLS 1.3 e2e testing.
 */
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
    this._applyManifests();
    await this.waitUntilReady();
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
          # Both probes use bash's /dev/tcp redirection, which is addressed as
          # /dev/tcp/<host>/<port>. Written with a colon the path is an ordinary
          # file and the probe always fails, so kubelet restarts Kafka while the
          # suite is still using the broker. Readiness requires the TLS listener
          # the tests connect to, not just any open port.
          readinessProbe:
            exec:
              command:
                - bash
                - -c
                - "echo >/dev/tcp/127.0.0.1/9093 && echo >/dev/tcp/127.0.0.1/9092"
            initialDelaySeconds: 15
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 12
          livenessProbe:
            exec:
              command:
                - bash
                - -c
                - "echo >/dev/tcp/127.0.0.1/9094"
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
