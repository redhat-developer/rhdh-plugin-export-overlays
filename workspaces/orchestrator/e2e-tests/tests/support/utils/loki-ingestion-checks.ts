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
 * so a stalled request cannot hang the caller. Never starts the query if
 * `parent` has already aborted.
 */
async function runBoundedQuery(
  query: LokiQueryFn,
  logQuery: string,
  lookbackSeconds: number,
  limit: number,
  timeoutMs: number,
  parent?: AbortSignal,
): Promise<LokiLogLine[]> {
  if (parent?.aborted) {
    throw abortError(parent);
  }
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

/**
 * Queries for the canary marker, narrowest stream first. Logging releases differ
 * in which labels the collector writes, and a pod-scoped miss can only ever mean
 * the pod filter did not match, so the namespace and the application tenant are
 * tried as fallbacks. The marker is unique to the canary pod, so any hit proves
 * its new logs reached Loki.
 */
export function canaryMarkerQueries(
  namespace: string,
  podName: string,
  marker: string,
): string[] {
  const filter = ` |= ${JSON.stringify(marker)}`;
  return [
    `${podLogSelector(namespace, podName)}${filter}`,
    `${lokiStreamSelector([["kubernetes_namespace_name", namespace]])}${filter}`,
    `${lokiStreamSelector([["openshift_log_type", "application"]])}${filter}`,
  ];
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
  /** Attempts with a fresh canary pod before giving up. */
  attempts?: number;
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
 * prints a unique marker, then polls Loki until it returns that exact marker.
 * Older logs from other pods prove nothing about new ingestion. Each attempt
 * starts its own pod and deletes it whether the attempt passes or fails, so a
 * collector that is still settling gets a second chance before the lane fails.
 */
export async function runLokiIngestionCanary(
  options: LokiIngestionCanaryOptions,
): Promise<void> {
  const attempts = Math.max(1, options.attempts ?? 2);
  const log = options.log ?? console.warn;
  const failures: string[] = [];

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await runLokiIngestionCanaryAttempt(options);
      return;
    } catch (error) {
      failures.push(`attempt ${attempt}: ${errorMessage(error)}`);
      if (attempt < attempts) {
        log(
          `Loki ingestion canary attempt ${attempt} failed; retrying with a new canary pod`,
        );
      }
    }
  }

  throw new Error(
    `Loki ingestion canary failed after ${attempts} attempt(s):\n${failures.join("\n")}`,
  );
}

async function runLokiIngestionCanaryAttempt(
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
  const logQueries = canaryMarkerQueries(namespace, podName, marker);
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
      for (const logQuery of logQueries) {
        if (now() >= deadline) {
          break;
        }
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
      }
      await sleep(pollMs);
    }

    const sections = [
      `Loki did not return canary marker ${marker} from pod ${podName} in namespace ${namespace} within ${timeoutMs}ms (last ${lastOutcome}).`,
      `Queries tried: ${logQueries.join(", ")}`,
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

/** One diagnostic Loki query and how to describe its result. */
type DiagnosticCheck = {
  /** Starts the check's report line and names it if it times out. */
  label: string;
  logQuery: string;
  describe: (lines: LokiLogLine[]) => string;
};

type DiagnosticResult = { line: string; timedOut: boolean };

/** The instance-ID and unfiltered query for each pod, then the namespace query. */
function workflowLogChecks(
  options: ResolvedWorkflowLogTimeoutOptions,
  podNames: string[],
): DiagnosticCheck[] {
  const { namespace, instanceId, limit, lookbackSeconds } = options;
  const checks: DiagnosticCheck[] = [];
  for (const podName of podNames) {
    checks.push(
      {
        label: `Workflow pod ${podName}, instance ${instanceId}`,
        logQuery: `${podLogSelector(namespace, podName)} |= ${JSON.stringify(instanceId)}`,
        describe: (lines) => {
          const matching = lines.filter((entry) =>
            entry.line.includes(instanceId),
          ).length;
          return matching > 0
            ? `${describeLineCount(matching, limit, lookbackSeconds)} containing the instance ID`
            : `Loki returned no line containing the instance ID in the last ${lookbackSeconds}s`;
        },
      },
      {
        label: `Workflow pod ${podName}, all logs`,
        logQuery: podLogSelector(namespace, podName),
        describe: (lines) =>
          lines.length > 0
            ? `${describeLineCount(lines.length, limit, lookbackSeconds)} (unfiltered; does not show the instance was logged)`
            : `Loki returned no lines in the last ${lookbackSeconds}s, so this pod's logs were not ingested`,
      },
    );
  }
  checks.push({
    label: `Namespace ${namespace}`,
    logQuery: lokiStreamSelector([["kubernetes_namespace_name", namespace]]),
    describe: (lines) =>
      lines.length > 0
        ? `${describeLineCount(lines.length, limit, lookbackSeconds)} (unfiltered; logs from other pods do not prove the workflow pod was ingested)`
        : `Loki returned no lines in the last ${lookbackSeconds}s`,
  });
  return checks;
}

/**
 * Runs one check under the shared budget signal. Never rejects: a check still
 * pending when the budget aborts is reported as timed out.
 */
async function runDiagnosticCheck(
  options: ResolvedWorkflowLogTimeoutOptions,
  check: DiagnosticCheck,
): Promise<DiagnosticResult> {
  const { query, lookbackSeconds, limit, budgetMs, signal } = options;
  try {
    const lines = await runBoundedQuery(
      query,
      check.logQuery,
      lookbackSeconds,
      limit,
      budgetMs,
      signal,
    );
    return {
      line: `${check.label}: ${check.describe(lines)}`,
      timedOut: false,
    };
  } catch (error) {
    if (signal.aborted) {
      return {
        line: `${check.label}: timed out; Loki returned no result within the ${budgetMs}ms diagnostics budget`,
        timedOut: true,
      };
    }
    return {
      line: `${check.label}: Loki query failed: ${errorMessage(error)}`,
      timedOut: false,
    };
  }
}

/** Finds the workflow pods; a failed or empty lookup is reported in `report`. */
function lookupWorkflowPods(
  options: ResolvedWorkflowLogTimeoutOptions,
  report: string[],
): string[] {
  const { namespace, workflow, oc } = options;
  const podSelector = `app.kubernetes.io/name=${workflow}`;
  try {
    const podNames = oc([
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
    return podNames;
  } catch (error) {
    report.push(
      `Workflow pod (${podSelector}) lookup failed: ${errorMessage(error)}`,
    );
    return [];
  }
}

/**
 * Explains a workflow-log timeout. For each workflow pod, reports whether Loki
 * finds the exact instance ID in that pod's logs, separately from the pod's
 * unfiltered line count; then reports the namespace's unfiltered line count.
 * The queries run concurrently under one `budgetMs` budget: when it runs out,
 * every pending query is aborted and reported as timed out, results that
 * already finished are kept, and no further query is started. Never rejects,
 * so the caller's timeout error is kept even if these diagnostics stall or fail.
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
  const deadline = Date.now() + budgetMs;
  const exhaustBudget = (): void =>
    controller.abort(
      new Error(`diagnostics budget of ${budgetMs}ms exhausted`),
    );
  const timer = setTimeout(exhaustBudget, budgetMs);
  const report: string[] = [];
  try {
    const podNames = lookupWorkflowPods(resolved, report);
    // The pod lookup is synchronous, so the timer cannot fire during it.
    if (Date.now() >= deadline) {
      exhaustBudget();
    }
    const checks = workflowLogChecks(resolved, podNames);
    const results = await Promise.all(
      checks.map((check) => runDiagnosticCheck(resolved, check)),
    );
    report.push(...results.map((result) => result.line));
    const timedOut = checks.filter((_, index) => results[index].timedOut);
    if (timedOut.length > 0) {
      report.push(
        `Loki ingestion diagnostics stopped after their ${budgetMs}ms budget; timed out: ${timedOut.map((check) => check.label).join("; ")}`,
      );
    }
  } catch (error) {
    report.push(`Loki ingestion diagnostics failed: ${errorMessage(error)}`);
  } finally {
    clearTimeout(timer);
  }
  return report.join("\n");
}
