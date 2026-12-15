import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeWorkflowLogTimeout,
  parseLokiQueryRangeLines,
  runLokiIngestionCanary,
} from "../tests/support/utils/loki-ingestion-checks.ts";

const ID = "0123abcd-4567-89ef-0123-456789abcdef";
const MARKER = `orchestrator-loki-canary-${ID}`;
const POD = "loki-ingestion-canary-0123abcd4567";

/** Fake clock: `sleep` advances time so polling loops terminate instantly. */
function fakeClock() {
  let current = 0;
  return {
    now: () => current,
    sleep: async (ms) => {
      current += ms;
    },
  };
}

function recordingOc(handlers = {}) {
  const calls = [];
  const oc = (args) => {
    calls.push(args);
    const handler = handlers[args[0]];
    return handler ? handler(args) : "";
  };
  return { oc, calls };
}

function canaryOptions(overrides) {
  return {
    namespace: "orch",
    id: ID,
    timeoutMs: 30_000,
    pollMs: 10_000,
    log: () => {},
    ...fakeClock(),
    ...overrides,
  };
}

test("parses Loki query_range streams into log lines", () => {
  const body = JSON.stringify({
    data: {
      result: [
        {
          stream: { pod: "a" },
          values: [
            ["1", "first"],
            ["2", "second"],
          ],
        },
        { stream: { pod: "b" }, values: [["3", "third"]] },
      ],
    },
  });
  assert.deepEqual(
    parseLokiQueryRangeLines(body).map((entry) => entry.line),
    ["first", "second", "third"],
  );
});

test("canary passes once Loki returns the exact marker and deletes the pod", async () => {
  const { oc, calls } = recordingOc();
  const queries = [];
  await runLokiIngestionCanary(
    canaryOptions({
      oc,
      attempts: 1,
      query: async (query) => {
        queries.push(query);
        return queries.length > 1 ? [{ labels: {}, line: MARKER }] : [];
      },
    }),
  );

  assert.deepEqual(
    queries.map((query) => query.split(" |= ")[0]),
    [
      `{kubernetes_namespace_name="orch", kubernetes_pod_name="${POD}"}`,
      `{kubernetes_namespace_name="orch"}`,
    ],
  );
  assert.ok(queries.every((query) => query.endsWith(`|= "${MARKER}"`)));
  const run = calls.find((args) => args[0] === "run");
  assert.ok(run.includes(POD));
  assert.ok(run.includes(`--env=LOKI_CANARY_MARKER=${MARKER}`));
  assert.deepEqual(calls.at(-1), [
    "delete",
    "pod",
    POD,
    "-n",
    "orch",
    "--ignore-not-found",
    "--wait=false",
  ]);
});

test("canary retries with a new pod when an attempt finds no marker", async () => {
  const { calls } = recordingOc();
  const logMessages = [];
  let runs = 0;
  let marker = "";

  await runLokiIngestionCanary({
    namespace: "orch",
    timeoutMs: 20_000,
    pollMs: 10_000,
    log: (message) => logMessages.push(message),
    ...fakeClock(),
    oc: (args) => {
      calls.push(args);
      if (args[0] === "run") {
        runs += 1;
        marker = args
          .find((arg) => arg.startsWith("--env=LOKI_CANARY_MARKER="))
          .replace("--env=LOKI_CANARY_MARKER=", "");
      }
      return "";
    },
    // Only the second pod's logs reach Loki.
    query: async () => (runs > 1 ? [{ labels: {}, line: marker }] : []),
  });

  const podNames = calls
    .filter((args) => args[0] === "run")
    .map((args) => args[1]);
  assert.equal(podNames.length, 2);
  assert.notEqual(podNames[0], podNames[1]);
  assert.ok(
    logMessages.some((message) => /attempt 1 failed; retrying/.test(message)),
  );
  assert.ok(
    logMessages.some((message) =>
      message.includes(`Loki returned canary marker ${marker}`),
    ),
  );
  assert.deepEqual(calls.at(-1), [
    "delete",
    "pod",
    podNames[1],
    "-n",
    "orch",
    "--ignore-not-found",
    "--wait=false",
  ]);
});

test("canary ignores lines that do not contain the marker", async () => {
  const { oc } = recordingOc();
  await assert.rejects(
    runLokiIngestionCanary(
      canaryOptions({
        oc,
        query: async () => [
          { labels: {}, line: "orchestrator-loki-canary-other" },
        ],
      }),
    ),
    /did not return canary marker/,
  );
});

test("canary timeout reports the last query error and diagnostics, then deletes the pod", async () => {
  const { oc, calls } = recordingOc({
    logs: () => MARKER,
    get: () => `${POD}   0/1   Completed`,
  });
  await assert.rejects(
    runLokiIngestionCanary(
      canaryOptions({
        oc,
        query: async () => {
          throw new Error("HTTP 503");
        },
        diagnostics: () => "pipeline diagnostics",
      }),
    ),
    (error) => {
      assert.match(error.message, /within 30000ms/);
      assert.match(error.message, /last query error: HTTP 503/);
      assert.match(
        error.message,
        new RegExp(`oc logs ${POD}[^\\n]*\\n${MARKER}`),
      );
      assert.match(error.message, /Completed/);
      assert.match(error.message, /pipeline diagnostics/);
      return true;
    },
  );
  assert.equal(calls.at(-1)[0], "delete");
});

test("canary deletes the pod when oc run fails", async () => {
  const { oc, calls } = recordingOc({
    run: () => {
      throw new Error("forbidden");
    },
  });
  await assert.rejects(
    runLokiIngestionCanary(canaryOptions({ oc, query: async () => [] })),
    /Failed to start Loki ingestion canary pod .*forbidden/,
  );
  assert.equal(calls.at(-1)[0], "delete");
});

test("canary aborts stalled Loki requests and still times out and deletes the pod", async () => {
  const { oc, calls } = recordingOc();
  const signals = [];
  await assert.rejects(
    runLokiIngestionCanary(
      canaryOptions({
        oc,
        attempts: 1,
        requestTimeoutMs: 5,
        // Never settles on its own; only the abort signal can end it.
        query: (_query, _lookback, _limit, signal) => {
          signals.push(signal);
          return new Promise(() => {});
        },
      }),
    ),
    /last query error: Loki query timed out after 5ms/,
  );
  // Three polls x three selector candidates.
  assert.equal(signals.length, 9);
  assert.ok(signals.every((signal) => signal?.aborted));
  assert.equal(calls.at(-1)[0], "delete");
});

const INSTANCE = "9f1c2d3e-instance";
const POD_QUERY = `{kubernetes_namespace_name="orch", kubernetes_pod_name="wf-pod-1"}`;

function timeoutOptions(overrides) {
  return {
    namespace: "orch",
    workflow: "test-object-type-uiprops",
    instanceId: INSTANCE,
    oc: recordingOc({ get: () => "wf-pod-1" }).oc,
    ...overrides,
  };
}

test("workflow-log timeout reports the instance ID, the unfiltered pod and the namespace separately", async () => {
  const queries = [];
  const report = await describeWorkflowLogTimeout(
    timeoutOptions({
      query: async (query) => {
        queries.push(query);
        if (query === `${POD_QUERY} |= "${INSTANCE}"`) {
          return [{ labels: {}, line: `started ${INSTANCE}` }];
        }
        return query === POD_QUERY
          ? [
              { labels: {}, line: "a" },
              { labels: {}, line: "b" },
            ]
          : [{ labels: {}, line: "other pod" }];
      },
    }),
  );
  assert.deepEqual(queries, [
    `${POD_QUERY} |= "${INSTANCE}"`,
    POD_QUERY,
    `{kubernetes_namespace_name="orch"}`,
  ]);
  const [instanceLine, podLine, namespaceLine] = report.split("\n");
  assert.match(
    instanceLine,
    /^Workflow pod wf-pod-1, instance 9f1c2d3e-instance: Loki returned 1 line\(s\) .* containing the instance ID$/,
  );
  assert.match(
    podLine,
    /^Workflow pod wf-pod-1, all logs: Loki returned 2 line\(s\)/,
  );
  assert.match(namespaceLine, /^Namespace orch: Loki returned 1 line\(s\)/);
  assert.match(namespaceLine, /do not prove the workflow pod was ingested/);
});

test("workflow-log timeout does not count unrelated pod logs as the instance ID", async () => {
  const report = await describeWorkflowLogTimeout(
    timeoutOptions({
      // The pod and namespace have logs, but none mention the instance ID; a
      // stray line without the ID must not count even if Loki returns it.
      query: async () => [{ labels: {}, line: "unrelated workflow output" }],
    }),
  );
  const [instanceLine, podLine, namespaceLine] = report.split("\n");
  assert.equal(
    instanceLine,
    "Workflow pod wf-pod-1, instance 9f1c2d3e-instance: Loki returned no line containing the instance ID in the last 3600s",
  );
  assert.match(
    podLine,
    /^Workflow pod wf-pod-1, all logs: Loki returned 1 line\(s\)/,
  );
  assert.match(namespaceLine, /^Namespace orch: Loki returned 1 line\(s\)/);
});

test("workflow-log timeout reports query errors for each target", async () => {
  const report = await describeWorkflowLogTimeout(
    timeoutOptions({
      query: async (query) => {
        throw new Error(
          query.includes("|=")
            ? "instance query 500"
            : query.includes("kubernetes_pod_name")
              ? "pod query 500"
              : "ns query 502",
        );
      },
    }),
  );
  assert.equal(
    report,
    [
      "Workflow pod wf-pod-1, instance 9f1c2d3e-instance: Loki query failed: instance query 500",
      "Workflow pod wf-pod-1, all logs: Loki query failed: pod query 500",
      "Namespace orch: Loki query failed: ns query 502",
    ].join("\n"),
  );
});

test("workflow-log timeout diagnostics stop at their budget when Loki stalls", async () => {
  const signals = [];
  const started = Date.now();
  const report = await describeWorkflowLogTimeout(
    timeoutOptions({
      budgetMs: 20,
      query: (_query, _lookback, _limit, signal) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    }),
  );
  assert.ok(Date.now() - started < 5_000);
  // All three queries start together rather than one after another.
  assert.equal(signals.length, 3);
  assert.ok(signals.every((signal) => signal?.aborted));
  assert.equal(
    report,
    [
      "Workflow pod wf-pod-1, instance 9f1c2d3e-instance: timed out; Loki returned no result within the 20ms diagnostics budget",
      "Workflow pod wf-pod-1, all logs: timed out; Loki returned no result within the 20ms diagnostics budget",
      "Namespace orch: timed out; Loki returned no result within the 20ms diagnostics budget",
      "Loki ingestion diagnostics stopped after their 20ms budget; timed out: Workflow pod wf-pod-1, instance 9f1c2d3e-instance; Workflow pod wf-pod-1, all logs; Namespace orch",
    ].join("\n"),
  );
});

test("workflow-log timeout keeps the pod and namespace results when only the instance-ID query stalls", async () => {
  const signals = new Map();
  const started = Date.now();
  const report = await describeWorkflowLogTimeout(
    timeoutOptions({
      budgetMs: 50,
      query: async (query, _lookback, _limit, signal) => {
        signals.set(query, signal);
        if (query === `${POD_QUERY} |= "${INSTANCE}"`) {
          return new Promise(() => {});
        }
        return query === POD_QUERY
          ? [
              { labels: {}, line: "a" },
              { labels: {}, line: "b" },
            ]
          : [{ labels: {}, line: "other pod" }];
      },
    }),
  );
  assert.ok(Date.now() - started < 5_000);
  assert.equal(signals.size, 3);
  assert.ok(signals.get(`${POD_QUERY} |= "${INSTANCE}"`).aborted);
  const lines = report.split("\n");
  assert.equal(lines.length, 4);
  assert.equal(
    lines[0],
    "Workflow pod wf-pod-1, instance 9f1c2d3e-instance: timed out; Loki returned no result within the 50ms diagnostics budget",
  );
  assert.match(
    lines[1],
    /^Workflow pod wf-pod-1, all logs: Loki returned 2 line\(s\)/,
  );
  assert.match(lines[2], /^Namespace orch: Loki returned 1 line\(s\)/);
  assert.equal(
    lines[3],
    "Loki ingestion diagnostics stopped after their 50ms budget; timed out: Workflow pod wf-pod-1, instance 9f1c2d3e-instance",
  );
});

test("workflow-log timeout starts no Loki query once the budget has run out", async () => {
  const queries = [];
  const report = await describeWorkflowLogTimeout(
    timeoutOptions({
      budgetMs: 10,
      // A synchronous pod lookup that outlasts the whole budget.
      oc: () => {
        const until = Date.now() + 30;
        while (Date.now() < until) {
          // busy-wait
        }
        return "wf-pod-1";
      },
      query: async (query) => {
        queries.push(query);
        return [];
      },
    }),
  );
  assert.deepEqual(queries, []);
  assert.match(
    report,
    /\nLoki ingestion diagnostics stopped after their 10ms budget; timed out: Workflow pod wf-pod-1, instance 9f1c2d3e-instance; Workflow pod wf-pod-1, all logs; Namespace orch$/,
  );
});

test("workflow-log timeout reports a failed or empty workflow pod lookup", async () => {
  const query = async () => [];
  const failed = await describeWorkflowLogTimeout(
    timeoutOptions({
      workflow: "wf",
      query,
      oc: () => {
        throw new Error("oc unreachable");
      },
    }),
  );
  assert.match(
    failed,
    /^Workflow pod \(app\.kubernetes\.io\/name=wf\) lookup failed: oc unreachable\n/,
  );
  assert.match(failed, /\nNamespace orch: Loki returned no lines/);

  const empty = await describeWorkflowLogTimeout(
    timeoutOptions({ workflow: "wf", query, oc: () => "" }),
  );
  assert.match(empty, /^Workflow pod: no pod in orch matches/);
  assert.match(empty, /\nNamespace orch: Loki returned no lines/);
});
