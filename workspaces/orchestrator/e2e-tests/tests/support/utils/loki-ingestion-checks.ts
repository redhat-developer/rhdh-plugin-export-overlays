import { randomUUID } from "node:crypto";

/** One log line returned by a Loki query_range call. */
export type LokiLogLine = { labels: Record<string, string>; line: string };

/** Runs a LogQL query against Loki; rejects on transport or HTTP errors. */
export type LokiQueryFn = (
  query: string,
  lookbackSeconds: number,
  limit: number,
) => Promise<LokiLogLine[]>;

/** Runs `oc <args>` and returns trimmed stdout; throws on a non-zero exit. */
export type OcFn = (args: string[]) => string;

export const LOKI_CANARY_DEFAULT_IMAGE =
  "registry.access.redhat.com/ubi9/ubi-minimal:latest";

const LOKI_CANARY_APP_LABEL = "app.kubernetes.io/name=loki-ingestion-canary";

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : String(error);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Flattens a Loki query_range JSON body into its log lines. */
export function parseLokiQueryRangeLines(body: string): LokiLogLine[] {
  const parsed = JSON.parse(body) as {
    data?: {
      result?: Array<{ stream?: Record<string, string>; values?: unknown[] }>;
    };
  };
  const lines: LokiLogLine[] = [];
  for (const stream of parsed.data?.result ?? []) {
    for (const value of stream.values ?? []) {
      if (Array.isArray(value) && typeof value[1] === "string") {
        lines.push({ labels: stream.stream ?? {}, line: value[1] });
      }
    }
  }
  return lines;
}

/** Builds a LogQL stream selector such as `{a="x", b="y"}`. */
export function lokiStreamSelector(
  labels: ReadonlyArray<readonly [string, string]>,
): string {
  const matchers = labels.map(
    ([name, value]) => `${name}=${JSON.stringify(value)}`,
  );
  return `{${matchers.join(", ")}}`;
}

function podLogSelector(namespace: string, podName: string): string {
  return lokiStreamSelector([
    ["kubernetes_namespace_name", namespace],
    ["kubernetes_pod_name", podName],
  ]);
}

/** `oc run` arguments for a short-lived pod that prints `marker` to stdout. */
export function buildLokiCanaryPodArgs(
  namespace: string,
  podName: string,
  marker: string,
  image: string,
): string[] {
  return [
    "run",
    podName,
    "-n",
    namespace,
    `--image=${image}`,
    "--restart=Never",
    `--labels=${LOKI_CANARY_APP_LABEL}`,
    `--env=LOKI_CANARY_MARKER=${marker}`,
    "--command",
    "--",
    "/bin/sh",
    "-c",
    'for i in 1 2 3 4 5 6; do echo "$LOKI_CANARY_MARKER"; sleep 5; done',
  ];
}

function ocOutput(oc: OcFn, args: string[]): string {
  try {
    return oc(args) || "(empty)";
  } catch (error) {
    return `(oc failed: ${errorMessage(error)})`;
  }
}

export type LokiIngestionCanaryOptions = {
  namespace: string;
  query: LokiQueryFn;
  oc: OcFn;
  image?: string;
  timeoutMs?: number;
  pollMs?: number;
  /** Unique suffix for the marker and pod name; random by default. */
  id?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Extra pipeline diagnostics appended to the timeout error. */
  diagnostics?: () => string;
  log?: (message: string) => void;
};

/**
 * Proves Loki ingests new logs from `namespace`: starts a short-lived pod that
 * prints a unique marker, then polls Loki until it returns that exact marker
 * from that pod. Older logs from other pods prove nothing about new ingestion.
 * The pod is deleted whether the check passes or fails.
 */
export async function runLokiIngestionCanary(
  options: LokiIngestionCanaryOptions,
): Promise<void> {
  const {
    namespace,
    query,
    oc,
    image = LOKI_CANARY_DEFAULT_IMAGE,
    timeoutMs = 300_000,
    pollMs = 10_000,
    sleep = defaultSleep,
    now = Date.now,
    diagnostics,
    log = console.warn,
  } = options;
  const id = options.id ?? randomUUID();
  const marker = `orchestrator-loki-canary-${id}`;
  const podName = `loki-ingestion-canary-${id
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 12)}`;
  const logQuery = `${podLogSelector(namespace, podName)} |= ${JSON.stringify(marker)}`;
  const lookbackSeconds = Math.ceil(timeoutMs / 1000) + 300;

  try {
    try {
      oc(buildLokiCanaryPodArgs(namespace, podName, marker, image));
    } catch (error) {
      throw new Error(
        `Failed to start Loki ingestion canary pod ${podName} in namespace ${namespace}: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    log(
      `Started canary pod ${podName} in ${namespace}; waiting for Loki to return marker ${marker}`,
    );

    const deadline = now() + timeoutMs;
    let lastOutcome = "no query completed";
    while (now() < deadline) {
      try {
        const lines = await query(logQuery, lookbackSeconds, 10);
        if (lines.some((entry) => entry.line.includes(marker))) {
          log(
            `Loki returned canary marker ${marker} from pod ${podName} in ${namespace}`,
          );
          return;
        }
        lastOutcome = `query succeeded with ${lines.length} line(s), none containing the marker`;
      } catch (error) {
        lastOutcome = `query error: ${errorMessage(error)}`;
      }
      await sleep(pollMs);
    }

    const sections = [
      `Loki did not return canary marker ${marker} from pod ${podName} in namespace ${namespace} within ${timeoutMs}ms (last ${lastOutcome}).`,
      `$ oc get pod ${podName} -n ${namespace} -o wide\n${ocOutput(oc, ["get", "pod", podName, "-n", namespace, "-o", "wide"])}`,
      `$ oc logs ${podName} -n ${namespace}\n${ocOutput(oc, ["logs", podName, "-n", namespace])}`,
    ];
    if (diagnostics) {
      sections.push(diagnostics());
    }
    throw new Error(sections.join("\n"));
  } finally {
    try {
      oc([
        "delete",
        "pod",
        podName,
        "-n",
        namespace,
        "--ignore-not-found",
        "--wait=false",
      ]);
    } catch (error) {
      log(
        `Failed to delete canary pod ${podName} in ${namespace}: ${errorMessage(error)}`,
      );
    }
  }
}

export type WorkflowLogTimeoutOptions = {
  namespace: string;
  /** SonataFlow name; its pods carry `app.kubernetes.io/name=<workflow>`. */
  workflow: string;
  query: LokiQueryFn;
  oc: OcFn;
  lookbackSeconds?: number;
  limit?: number;
};

function describeLineCount(
  lines: LokiLogLine[],
  limit: number,
  lookbackSeconds: number,
): string {
  const count = lines.length >= limit ? `${limit}+` : String(lines.length);
  return `Loki returned ${count} line(s) in the last ${lookbackSeconds}s`;
}

async function describeWorkflowPodLogs(
  options: Required<WorkflowLogTimeoutOptions>,
): Promise<string[]> {
  const { namespace, workflow, query, oc, lookbackSeconds, limit } = options;
  const podSelector = `app.kubernetes.io/name=${workflow}`;
  let podNames: string[];
  try {
    podNames = oc([
      "get",
      "pods",
      "-n",
      namespace,
      "-l",
      podSelector,
      "-o",
      "jsonpath={.items[*].metadata.name}",
    ])
      .split(/\s+/)
      .filter(Boolean);
  } catch (error) {
    return [
      `Workflow pod (${podSelector}) lookup failed: ${errorMessage(error)}`,
    ];
  }
  if (podNames.length === 0) {
    return [
      `Workflow pod: no pod in ${namespace} matches ${podSelector}, so its logs could not be queried`,
    ];
  }

  const results: string[] = [];
  for (const podName of podNames) {
    try {
      const lines = await query(
        podLogSelector(namespace, podName),
        lookbackSeconds,
        limit,
      );
      results.push(
        lines.length > 0
          ? `Workflow pod ${podName}: ${describeLineCount(lines, limit, lookbackSeconds)}`
          : `Workflow pod ${podName}: Loki returned no lines in the last ${lookbackSeconds}s, so this pod's logs were not ingested`,
      );
    } catch (error) {
      results.push(
        `Workflow pod ${podName}: Loki query failed: ${errorMessage(error)}`,
      );
    }
  }
  return results;
}

async function describeNamespaceLogs(
  options: Required<WorkflowLogTimeoutOptions>,
): Promise<string> {
  const { namespace, query, lookbackSeconds, limit } = options;
  try {
    const lines = await query(
      lokiStreamSelector([["kubernetes_namespace_name", namespace]]),
      lookbackSeconds,
      limit,
    );
    return lines.length > 0
      ? `Namespace ${namespace}: ${describeLineCount(lines, limit, lookbackSeconds)} (logs from other pods do not prove the workflow pod was ingested)`
      : `Namespace ${namespace}: Loki returned no lines in the last ${lookbackSeconds}s`;
  } catch (error) {
    return `Namespace ${namespace}: Loki query failed: ${errorMessage(error)}`;
  }
}

/**
 * Explains a workflow-log timeout: queries Loki for the workflow pod's logs and
 * for the namespace's logs, and reports each result (or query error) separately.
 */
export async function describeWorkflowLogTimeout(
  options: WorkflowLogTimeoutOptions,
): Promise<string> {
  const resolved: Required<WorkflowLogTimeoutOptions> = {
    lookbackSeconds: 3600,
    limit: 100,
    ...options,
  };
  const podResults = await describeWorkflowPodLogs(resolved);
  const namespaceResult = await describeNamespaceLogs(resolved);
  return [...podResults, namespaceResult].join("\n");
}
