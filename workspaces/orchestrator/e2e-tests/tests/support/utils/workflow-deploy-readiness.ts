/**
 * CI-only SonataFlow deploy readiness helpers.
 * Operator version detection, image tag resolution, deployment wait, and failure diagnostics.
 */

import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const WORKFLOW_DEPLOYMENT_TIMEOUT_MS = 600_000;
export const POSTGRES_ALIGN_TIMEOUT_MS = 300_000;
export const KNATIVE_SERVING_READY_TIMEOUT_MS = 900_000;

const KNATIVE_SERVING_NS = "knative-serving";
const KNATIVE_SERVING_NAME = "knative-serving";

export const SERVERLESS_OPERATOR_PACKAGE = "serverless-operator";
export const LOGIC_OPERATOR_PACKAGE = "logic-operator";

export type WorkflowOcDeps = {
  runOc: (args: string[], timeoutMs?: number) => string;
};

type CsvList = {
  items?: Array<{
    spec?: { name?: string; version?: string };
    status?: { phase?: string };
  }>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseOcJson<T>(
  deps: WorkflowOcDeps,
  args: string[],
  timeoutMs: number,
): T | undefined {
  try {
    return JSON.parse(deps.runOc(args, timeoutMs)) as T;
  } catch {
    return undefined;
  }
}

function compareMajorMinor(a: string, b: string): number {
  const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
  const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
  if (aMajor !== bMajor) return aMajor - bMajor;
  return aMinor - bMinor;
}

function detectOperatorVersionByPackageName(
  deps: WorkflowOcDeps,
  packageName: string,
): string {
  const data = parseOcJson<CsvList>(
    deps,
    ["get", "csv", "-n", "openshift-operators", "-o", "json"],
    30_000,
  );
  if (!data?.items?.length) return "";

  const csv = data.items.find(
    (item) =>
      item.spec?.name === packageName && item.status?.phase === "Succeeded",
  );
  return csv?.spec?.version ?? "";
}

export function getOperatorMajorMinorVersions(deps: WorkflowOcDeps): {
  osMajorMinor: string;
  oslMajorMinor: string;
} {
  const toMajorMinor = (version: string) =>
    version.replace(/^(\d+\.\d+).*/, "$1") || "";

  return {
    oslMajorMinor: toMajorMinor(
      detectOperatorVersionByPackageName(deps, LOGIC_OPERATOR_PACKAGE),
    ),
    osMajorMinor: toMajorMinor(
      detectOperatorVersionByPackageName(deps, SERVERLESS_OPERATOR_PACKAGE),
    ),
  };
}

/**
 * Pick a published Quay workflow image tag when OS and OSL versions differ.
 * Quay typically only has images for the lower published OSL line (e.g. osl_1_37).
 */
export function resolveWorkflowImageMajorMinor(
  osMajorMinor: string,
  oslMajorMinor: string,
): string {
  const envOverride = process.env.SERVERLESS_WORKFLOW_IMAGE_OSL?.trim();
  if (envOverride) {
    return envOverride.replace(/^osl_(\d+)_(\d+)$/i, "$1.$2");
  }

  if (!osMajorMinor && !oslMajorMinor) return "";
  if (!osMajorMinor) return oslMajorMinor;
  if (!oslMajorMinor) return osMajorMinor;

  if (osMajorMinor === oslMajorMinor) {
    return oslMajorMinor;
  }

  return compareMajorMinor(osMajorMinor, oslMajorMinor) <= 0
    ? osMajorMinor
    : oslMajorMinor;
}

function formatOcFailure(err: unknown): string {
  if (err instanceof Error) {
    const m = err.message.trim();
    return m.includes("\n") ? (m.split("\n")[0] ?? m) : m;
  }
  return String(err);
}

/** True when the workflow Deployment exists (no stderr spam from NotFound). */
export function workflowDeploymentExists(
  namespace: string,
  workflow: string,
  deps: WorkflowOcDeps,
): boolean {
  const out = deps.runOc(
    [
      "get",
      "deployment",
      workflow,
      "-n",
      namespace,
      "--ignore-not-found",
      "-o",
      "name",
    ],
    15_000,
  );
  return out.trim().length > 0;
}

type SonataFlowPlatformStatus = {
  status?: {
    conditions?: Array<{ type?: string; status?: string; message?: string }>;
  };
};

type KnativeServingStatus = {
  status?: {
    conditions?: Array<{ type?: string; status?: string; message?: string }>;
  };
};

function knativeServingCrdPresent(deps: WorkflowOcDeps): boolean {
  try {
    deps.runOc(
      ["get", "crd", "services.serving.knative.dev", "-o", "name"],
      30_000,
    );
    return true;
  } catch {
    return false;
  }
}

function ocErrorText(err: unknown): string {
  if (!err || typeof err !== "object") {
    return String(err);
  }
  const e = err as {
    message?: string;
    stderr?: Buffer | string;
    stdout?: Buffer | string;
  };
  const stdio = (value: Buffer | string | undefined): string => {
    if (value == null) {
      return "";
    }
    return typeof value === "string" ? value : value.toString("utf-8");
  };
  return [e.message, stdio(e.stderr), stdio(e.stdout)]
    .filter(Boolean)
    .join("\n");
}

function applyKnativeServingManifest(deps: WorkflowOcDeps): void {
  const manifestPath = join("/tmp", `knative-serving-${process.pid}.yaml`);
  writeFileSync(
    manifestPath,
    `apiVersion: operator.knative.dev/v1beta1
kind: KnativeServing
metadata:
  name: ${KNATIVE_SERVING_NAME}
  namespace: ${KNATIVE_SERVING_NS}
`,
    "utf-8",
  );
  try {
    deps.runOc(["apply", "-f", manifestPath], 60_000);
  } catch (err) {
    // Parallel Playwright projects race on this cluster-scoped CR.
    if (ocErrorText(err).includes("AlreadyExists")) {
      console.warn(
        "[deploy-sonataflow] KnativeServing already exists; continuing",
      );
      return;
    }
    throw err;
  } finally {
    try {
      unlinkSync(manifestPath);
    } catch {
      /* ignore */
    }
  }
}

function knativeServingReady(deps: WorkflowOcDeps): boolean {
  const ks = parseOcJson<KnativeServingStatus>(
    deps,
    [
      "get",
      "knativeserving",
      KNATIVE_SERVING_NAME,
      "-n",
      KNATIVE_SERVING_NS,
      "-o",
      "json",
    ],
    30_000,
  );
  if (!ks?.status?.conditions?.length) {
    return false;
  }
  const ready = ks.status.conditions.find((c) => c.type === "Ready");
  const install = ks.status.conditions.find(
    (c) => c.type === "InstallSucceeded",
  );
  return ready?.status === "True" && install?.status === "True";
}

/** Ensure Knative Serving exists and reaches Ready before workflow reconciliation. */
export async function ensureKnativeServing(
  deps: WorkflowOcDeps,
  timeoutMs = KNATIVE_SERVING_READY_TIMEOUT_MS,
): Promise<void> {
  if (!knativeServingCrdPresent(deps)) {
    console.warn(
      "[deploy-sonataflow] Knative Serving CRD not present yet; waiting for serverless operator reconciliation",
    );
  }

  if (!knativeServingReady(deps)) {
    console.warn(
      "[deploy-sonataflow] Ensuring KnativeServing instance exists in knative-serving namespace",
    );
    applyKnativeServingManifest(deps);
  }

  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    if (knativeServingReady(deps)) {
      console.warn("[deploy-sonataflow] KnativeServing is Ready");
      return;
    }
    if (attempt === 1 || attempt % 6 === 0) {
      const ks = parseOcJson<KnativeServingStatus>(
        deps,
        [
          "get",
          "knativeserving",
          KNATIVE_SERVING_NAME,
          "-n",
          KNATIVE_SERVING_NS,
          "-o",
          "json",
        ],
        30_000,
      );
      const ready = ks?.status?.conditions?.find((c) => c.type === "Ready");
      const install = ks?.status?.conditions?.find(
        (c) => c.type === "InstallSucceeded",
      );
      console.warn(
        `[deploy-sonataflow] Waiting for KnativeServing Ready (attempt ${attempt}, ready=${ready?.status ?? "unknown"}, install=${install?.status ?? "unknown"}${ready?.message ? `, message=${ready.message}` : ""})`,
      );
    }
    await sleep(10_000);
  }

  throw new Error(
    `[deploy-sonataflow] TIMEOUT (${timeoutMs}ms): KnativeServing/${KNATIVE_SERVING_NAME} did not become Ready`,
  );
}

/** Wait until SonataFlowPlatform reports Succeed=True (operator can reconcile workflows). */
export async function waitForSonataFlowPlatformReady(
  namespace: string,
  timeoutMs: number,
  deps: WorkflowOcDeps,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    const platform = parseOcJson<SonataFlowPlatformStatus>(
      deps,
      [
        "get",
        "sonataflowplatform",
        "sonataflow-platform",
        "-n",
        namespace,
        "-o",
        "json",
      ],
      30_000,
    );
    const succeed = platform?.status?.conditions?.find(
      (c) => c.type === "Succeed",
    );
    if (succeed?.status === "True") {
      return;
    }
    if (attempt === 1 || attempt % 6 === 0) {
      console.warn(
        `[deploy-sonataflow] Waiting for SonataFlowPlatform Succeed=True (attempt ${attempt}, status=${succeed?.status ?? "unknown"}${succeed?.message ? `, message=${succeed.message}` : ""})`,
      );
    }
    await sleep(5_000);
  }
  throw new Error(
    `[deploy-sonataflow] TIMEOUT (${timeoutMs}ms): SonataFlowPlatform/sonataflow-platform did not reach Succeed=True`,
  );
}

/**
 * CI failure diagnostics — mirrors:
 *   oc get deploy -n <namespace>
 *   oc describe sonataflow <workflow> -n <namespace>  (status/conditions in describe output)
 */
export function logWorkflowDeployCiDiagnostics(
  namespace: string,
  workflows: readonly string[],
  runOc: WorkflowOcDeps["runOc"],
): void {
  const banner = (title: string) => {
    console.error(`\n===== [orchestrator-e2e deploy failure] ${title} =====\n`);
  };

  const safeOc = (args: string[], timeoutMs = 120_000): string | undefined => {
    try {
      return runOc(args, timeoutMs);
    } catch (err) {
      console.error(
        `[orchestrator-e2e deploy failure] oc ${args.join(" ")} failed: ${formatOcFailure(err)}`,
      );
      return undefined;
    }
  };

  const dumpOc = (out: string | undefined, emptyHint: string) => {
    if (out === undefined) return;
    if (out.trim().length > 0) {
      console.error(out);
    } else {
      console.error(emptyHint);
    }
  };

  banner(`oc describe sonataflowplatform sonataflow-platform -n ${namespace}`);
  dumpOc(
    safeOc(
      [
        "describe",
        "sonataflowplatform",
        "sonataflow-platform",
        "-n",
        namespace,
      ],
      120_000,
    ),
    "(describe sonataflowplatform/sonataflow-platform — empty or not found)",
  );

  banner(`oc get deploy -n ${namespace}`);
  dumpOc(
    safeOc(["get", "deploy", "-n", namespace], 60_000),
    "(no Deployments in namespace)",
  );

  banner(`oc get jobs,pods -n ${namespace}`);
  dumpOc(
    safeOc(["get", "jobs,pods", "-n", namespace], 60_000),
    "(no Jobs or Pods beyond platform/postgres)",
  );

  for (const operatorNs of [
    "openshift-operators",
    "openshift-serverless-logic",
  ]) {
    banner(`operator pods/deployments in ${operatorNs}`);
    dumpOc(
      safeOc(["get", "deploy,pods", "-n", operatorNs], 60_000),
      `(no deployments/pods in ${operatorNs})`,
    );
  }

  banner(`KnativeServing in ${KNATIVE_SERVING_NS}`);
  dumpOc(
    safeOc(
      [
        "describe",
        "knativeserving",
        KNATIVE_SERVING_NAME,
        "-n",
        KNATIVE_SERVING_NS,
      ],
      120_000,
    ),
    "(KnativeServing not installed)",
  );

  for (const workflow of workflows) {
    banner(`oc describe sonataflow ${workflow} -n ${namespace}`);
    dumpOc(
      safeOc(["describe", "sonataflow", workflow, "-n", namespace], 120_000),
      `(describe sonataflow/${workflow} — empty or not found)`,
    );
    dumpOc(
      safeOc(
        [
          "get",
          "sonataflow",
          workflow,
          "-n",
          namespace,
          "-o",
          "jsonpath={.status.conditions}",
        ],
        60_000,
      ),
      "(no status.conditions on SonataFlow CR)",
    );
  }
}

/** Wait until the SonataFlow operator creates the workflow Deployment. */
export async function waitForWorkflowDeployment(
  namespace: string,
  workflow: string,
  timeoutMs: number,
  deps: WorkflowOcDeps,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    if (workflowDeploymentExists(namespace, workflow, deps)) {
      return;
    }
    if (attempt === 1 || attempt % 30 === 0) {
      console.warn(
        `[deploy-sonataflow] Waiting for deployment/${workflow} in ${namespace} (attempt ${attempt})`,
      );
    }
    await sleep(2_000);
  }

  logWorkflowDeployCiDiagnostics(namespace, [workflow], deps.runOc);
  throw new Error(
    `[deploy-sonataflow] TIMEOUT (${timeoutMs}ms): deployment/${workflow} was not created in namespace ${namespace}`,
  );
}

/** True when every pod of the workflow Deployment reports Ready. */
function workflowPodsReady(
  namespace: string,
  workflow: string,
  deps: WorkflowOcDeps,
): boolean {
  const pods = parseOcJson<{
    items?: Array<{
      status?: { conditions?: Array<{ type?: string; status?: string }> };
    }>;
  }>(
    deps,
    [
      "get",
      "pods",
      "-n",
      namespace,
      "-l",
      `sonataflow.org/workflow-app=${workflow}`,
      "-o",
      "json",
    ],
    30_000,
  );
  const items = pods?.items ?? [];
  return (
    items.length > 0 &&
    items.every(
      (pod) =>
        pod.status?.conditions?.some(
          (condition) =>
            condition.type === "Ready" && condition.status === "True",
        ) ?? false,
    )
  );
}

/**
 * `rollout status` can return while the operator still rebuilds the workflow
 * Deployment (patching the postgres datasource changes the pod template), so the
 * pod that answers the first Run as Event may be seconds old. A Kafka-triggered
 * run on a pod whose consumer group is still rebalancing is lost silently: the UI
 * keeps showing "No runs yet". Wait for the live pod, then let the consumer group
 * settle before the test publishes an event.
 */
export async function waitForWorkflowPodReady(
  namespace: string,
  workflow: string,
  timeoutMs: number,
  deps: WorkflowOcDeps,
  settleMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt++;
    if (workflowPodsReady(namespace, workflow, deps)) {
      await sleep(settleMs);
      console.warn(
        `[deploy-sonataflow] deployment/${workflow} pods ready in ${namespace}, settled ${settleMs}ms`,
      );
      return;
    }
    if (attempt === 1 || attempt % 30 === 0) {
      console.warn(
        `[deploy-sonataflow] Waiting for a ready pod of deployment/${workflow} in ${namespace} (attempt ${attempt})`,
      );
    }
    await sleep(2_000);
  }

  logWorkflowDeployCiDiagnostics(namespace, [workflow], deps.runOc);
  throw new Error(
    `[deploy-sonataflow] TIMEOUT (${timeoutMs}ms): no ready pod for workflow ${workflow} in namespace ${namespace}`,
  );
}

/** Workflow deployment dumps for deploy failure diagnostics. */
export function logWorkflowDeployFailureDiagnostics(
  namespace: string,
  workflows: readonly string[],
  runOc: WorkflowOcDeps["runOc"],
): void {
  logWorkflowDeployCiDiagnostics(namespace, workflows, runOc);
}
