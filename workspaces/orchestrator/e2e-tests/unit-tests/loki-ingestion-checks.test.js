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
  let attempt = 0;
  await runLokiIngestionCanary(
    canaryOptions({
      oc,
      query: async (query) => {
        queries.push(query);
        attempt++;
        return attempt < 2 ? [] : [{ labels: {}, line: MARKER }];
      },
    }),
  );

  assert.equal(attempt, 2);
  assert.equal(
    queries[0],
    `{kubernetes_namespace_name="orch", kubernetes_pod_name="${POD}"} |= "${MARKER}"`,
  );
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

test("workflow-log timeout reports the workflow pod and namespace separately", async () => {
  const { oc } = recordingOc({ get: () => "wf-pod-1" });
  const report = await describeWorkflowLogTimeout({
    namespace: "orch",
    workflow: "test-object-type-uiprops",
    oc,
    query: async (query) =>
      query.includes("kubernetes_pod_name")
        ? []
        : [{ labels: {}, line: "other pod" }],
  });
  const [podLine, namespaceLine] = report.split("\n");
  assert.match(podLine, /^Workflow pod wf-pod-1: Loki returned no lines/);
  assert.match(namespaceLine, /^Namespace orch: Loki returned 1 line\(s\)/);
  assert.match(namespaceLine, /do not prove the workflow pod was ingested/);
});

test("workflow-log timeout reports query errors for each target", async () => {
  const { oc } = recordingOc({ get: () => "wf-pod-1" });
  const report = await describeWorkflowLogTimeout({
    namespace: "orch",
    workflow: "test-object-type-uiprops",
    oc,
    query: async (query) => {
      throw new Error(
        query.includes("kubernetes_pod_name")
          ? "pod query 500"
          : "ns query 502",
      );
    },
  });
  assert.equal(
    report,
    [
      "Workflow pod wf-pod-1: Loki query failed: pod query 500",
      "Namespace orch: Loki query failed: ns query 502",
    ].join("\n"),
  );
});

test("workflow-log timeout reports a failed or empty workflow pod lookup", async () => {
  const query = async () => [];
  const failed = await describeWorkflowLogTimeout({
    namespace: "orch",
    workflow: "wf",
    query,
    oc: () => {
      throw new Error("oc unreachable");
    },
  });
  assert.match(
    failed,
    /^Workflow pod \(app\.kubernetes\.io\/name=wf\) lookup failed: oc unreachable\n/,
  );

  const empty = await describeWorkflowLogTimeout({
    namespace: "orch",
    workflow: "wf",
    query,
    oc: () => "",
  });
  assert.match(empty, /^Workflow pod: no pod in orch matches/);
  assert.match(empty, /\nNamespace orch: Loki returned no lines/);
});
