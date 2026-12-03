import { randomUUID } from "node:crypto";

/** One log line returned by a Loki query_range call. */
export type LokiLogLine = { labels: Record<string, string>; line: string };

/**
 * Runs a LogQL query against Loki; rejects on transport or HTTP errors.
 * Implementations should cancel the request when `signal` aborts.
 */
export type LokiQueryFn = (
  query: string,
  lookbackSeconds: number,
  limit: number,
  signal?: AbortSignal,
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

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Loki query aborted");
}

/**
 * Runs one Loki query with an AbortSignal that fires after `timeoutMs` or when
 * `parent` aborts. Rejects at that point even if the query ignores the signal,
 * so a stalled request cannot hang the caller.
 */
async function runBoundedQuery(
  query: LokiQueryFn,
  logQuery: string,
  lookbackSeconds: number,
  limit: number,
  timeoutMs: number,
  parent?: AbortSignal,
): Promise<LokiLogLine[]> {
  const controller = new AbortController();
  const signal = parent
    ? AbortSignal.any([controller.signal, parent])
    : controller.signal;
  let onAbort = (): void => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
  });
  const timer = setTimeout(
    () =>
      controller.abort(
        new Error(`Loki query timed out after ${timeoutMs}ms: ${logQuery}`),
      ),
    timeoutMs,
  );
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    return await Promise.race([
      query(logQuery, lookbackSeconds, limit, signal),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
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
  /** Abort a single Loki request after this long (capped at the time left). */
  requestTimeoutMs?: number;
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
    requestTimeoutMs = 30_000,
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
        const lines = await runBoundedQuery(
          query,
          logQuery,
          lookbackSeconds,
          10,
          Math.max(1, Math.min(requestTimeoutMs, deadline - now())),
        );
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
  /** Instance ID the timed-out wait was looking for. */
  instanceId: string;
  query: LokiQueryFn;
  /** Synchronous; give it a short timeout, as the budget cannot interrupt it. */
  oc: OcFn;
  lookbackSeconds?: number;
  limit?: number;
  /** Overall time allowed for every diagnostic query together. */
  budgetMs?: number;
};

type ResolvedWorkflowLogTimeoutOptions = Required<WorkflowLogTimeoutOptions> & {
  signal: AbortSignal;
};

function describeLineCount(
  count: number,
  limit: number,
  lookbackSeconds: number,
): string {
  const shown = count >= limit ? `${limit}+` : String(count);
  return `Loki returned ${shown} line(s) in the last ${lookbackSeconds}s`;
}

function boundedDiagnosticQuery(
  options: ResolvedWorkflowLogTimeoutOptions,
  logQuery: string,
): Promise<LokiLogLine[]> {
  const { query, lookbackSeconds, limit, budgetMs, signal } = options;
  return runBoundedQuery(
    query,
    logQuery,
    lookbackSeconds,
    limit,
    budgetMs,
    signal,
  );
}

async function describeWorkflowPodInstanceLogs(
  options: ResolvedWorkflowLogTimeoutOptions,
  podName: string,
): Promise<string> {
  const { namespace, instanceId, limit, lookbackSeconds } = options;
  const prefix = `Workflow pod ${podName}, instance ${instanceId}`;
  try {
    const lines = await boundedDiagnosticQuery(
      options,
      `${podLogSelector(namespace, podName)} |= ${JSON.stringify(instanceId)}`,
    );
    const matching = lines.filter((entry) =>
      entry.line.includes(instanceId),
    ).length;
    return matching > 0
      ? `${prefix}: ${describeLineCount(matching, limit, lookbackSeconds)} containing the instance ID`
      : `${prefix}: Loki returned no line containing the instance ID in the last ${lookbackSeconds}s`;
  } catch (error) {
    return `${prefix}: Loki query failed: ${errorMessage(error)}`;
  }
}

async function describeWorkflowPodAllLogs(
  options: ResolvedWorkflowLogTimeoutOptions,
  podName: string,
): Promise<string> {
  const { namespace, limit, lookbackSeconds } = options;
  const prefix = `Workflow pod ${podName}, all logs`;
  try {
    const lines = await boundedDiagnosticQuery(
      options,
      podLogSelector(namespace, podName),
    );
    return lines.length > 0
      ? `${prefix}: ${describeLineCount(lines.length, limit, lookbackSeconds)} (unfiltered; does not show the instance was logged)`
      : `${prefix}: Loki returned no lines in the last ${lookbackSeconds}s, so this pod's logs were not ingested`;
  } catch (error) {
    return `${prefix}: Loki query failed: ${errorMessage(error)}`;
  }
}

async function describeNamespaceLogs(
  options: ResolvedWorkflowLogTimeoutOptions,
): Promise<string> {
  const { namespace, limit, lookbackSeconds } = options;
  try {
    const lines = await boundedDiagnosticQuery(
      options,
      lokiStreamSelector([["kubernetes_namespace_name", namespace]]),
    );
    return lines.length > 0
      ? `Namespace ${namespace}: ${describeLineCount(lines.length, limit, lookbackSeconds)} (unfiltered; logs from other pods do not prove the workflow pod was ingested)`
      : `Namespace ${namespace}: Loki returned no lines in the last ${lookbackSeconds}s`;
  } catch (error) {
    return `Namespace ${namespace}: Loki query failed: ${errorMessage(error)}`;
  }
}

/** Appends one result line per check to `report` as each check finishes. */
async function collectWorkflowLogDiagnostics(
  options: ResolvedWorkflowLogTimeoutOptions,
  report: string[],
): Promise<void> {
  const { namespace, workflow, oc } = options;
  const podSelector = `app.kubernetes.io/name=${workflow}`;
  let podNames: string[] = [];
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
    if (podNames.length === 0) {
      report.push(
        `Workflow pod: no pod in ${namespace} matches ${podSelector}, so its logs could not be queried`,
      );
    }
  } catch (error) {
    report.push(
      `Workflow pod (${podSelector}) lookup failed: ${errorMessage(error)}`,
    );
  }

  for (const podName of podNames) {
    report.push(await describeWorkflowPodInstanceLogs(options, podName));
    report.push(await describeWorkflowPodAllLogs(options, podName));
  }
  report.push(await describeNamespaceLogs(options));
}

/**
 * Explains a workflow-log timeout. For each workflow pod, reports whether Loki
 * finds the exact instance ID in that pod's logs, separately from the pod's
 * unfiltered line count; then reports the namespace's unfiltered line count.
 * Every query is aborted once `budgetMs` has passed. Never rejects, so the
 * caller's timeout error is kept even if these diagnostics stall or fail.
 */
export async function describeWorkflowLogTimeout(
  options: WorkflowLogTimeoutOptions,
): Promise<string> {
  const controller = new AbortController();
  const resolved: ResolvedWorkflowLogTimeoutOptions = {
    lookbackSeconds: 3600,
    limit: 100,
    budgetMs: 30_000,
    ...options,
    signal: controller.signal,
  };
  const { budgetMs } = resolved;
  const report: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budgetExhausted = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(
        new Error(`diagnostics budget of ${budgetMs}ms exhausted`),
      );
      resolve(true);
    }, budgetMs);
  });
  try {
    const exhausted = await Promise.race([
      collectWorkflowLogDiagnostics(resolved, report).then(() => false),
      budgetExhausted,
    ]);
    if (exhausted) {
      report.push(
        `Loki ingestion diagnostics stopped after their ${budgetMs}ms budget; checks not listed above did not run`,
      );
    }
  } catch (error) {
    report.push(`Loki ingestion diagnostics failed: ${errorMessage(error)}`);
  } finally {
    clearTimeout(timer);
  }
  return [...report].join("\n");
}
