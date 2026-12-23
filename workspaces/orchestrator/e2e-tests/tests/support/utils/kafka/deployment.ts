// Deploys Kafka via Strimzi 1.4.0 operator (Java 25 PQC, quay.io/strimzi/kafka:1.4.0-kafka-4.4.0).
// The operator is installed directly from the GitHub release YAML, not via OLM
// (see install-orchestrator-kafka.sh for why OLM doesn't work on OCP 4.29).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

type Pod = {
  metadata?: { name?: string };
  status?: {
    conditions?: { type?: string; status?: string }[];
  };
};

/** Same pattern as e2e-test-utils ocBin(): avoid PATH-based resolution. */
function bashBin(): string {
  const candidates = [
    process.env.BASH_PATH,
    "/bin/bash",
    "/usr/bin/bash",
    "/usr/local/bin/bash",
  ].filter((p): p is string => Boolean(p));
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("bash not found; set BASH_PATH");
  return found;
}

/** Same as e2e-test-utils ocBin(): avoid PATH-based resolution. */
function ocBin(): string {
  const candidates = [
    process.env.OC_PATH,
    "/usr/local/bin/oc",
    "/usr/bin/oc",
  ].filter((p): p is string => Boolean(p));
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("oc not found; set OC_PATH");
  return found;
}

function runCli(
  args: string[],
  options: { input?: string; timeoutMs?: number } = {},
): string {
  return execFileSync(ocBin(), args, {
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
      const out = runCli([
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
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
  public bootstrapUrl = "";

  async deploy(namespace: string): Promise<void> {
    console.warn(
      `[KafkaDeployment] Starting Kafka deployment in ${namespace}...`,
    );

    this._createNamespaceIfNotExists(namespace);
    const kafkaBootstrap = this._deployViaOperator(namespace);
    this.bootstrapUrl = kafkaBootstrap;
    console.warn(
      `[KafkaDeployment] Kafka TLS ready at ${this.bootstrapUrl} (via Strimzi operator)`,
    );
  }

  private _deployViaOperator(namespace: string): string {
    const script = join(
      import.meta.dirname,
      "../../scripts/install-orchestrator-kafka.sh",
    );
    console.warn(
      `[KafkaDeployment] Installing Kafka via Strimzi operator (script: ${script})...`,
    );
    const result = spawnSync(bashBin(), [script], {
      encoding: "utf-8",
      timeout: 1_800_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, ["KAFKA_NAMESPACE"]: namespace },
    });
    if (result.stderr) console.warn(result.stderr.trimEnd());
    if (result.error)
      throw new Error(
        `install-orchestrator-kafka.sh failed: ${result.error.message}`,
      );
    if (result.status !== 0)
      throw new Error(
        `install-orchestrator-kafka.sh exited ${result.status}: ${result.stderr || result.stdout}`,
      );
    const bootstrap = result.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .pop()
      ?.trim();
    if (!bootstrap?.includes(":"))
      throw new Error(
        `install script did not return bootstrap: ${result.stdout}`,
      );
    return bootstrap;
  }

  private _createNamespaceIfNotExists(namespace: string): void {
    if (!namespace?.trim()) throw new Error("Namespace is required");
    try {
      runCli(["get", "namespace", namespace]);
      console.warn(`✓ Namespace ${namespace} already exists`);
    } catch {
      runCli(["create", "namespace", namespace]);
      console.warn(`✓ Created namespace ${namespace}`);
    }
  }
}
