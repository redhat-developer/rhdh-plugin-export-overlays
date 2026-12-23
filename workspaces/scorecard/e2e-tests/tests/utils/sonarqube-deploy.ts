import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import https from "node:https";
import path from "node:path";
import {
  type KubernetesClientHelper,
  runQuietUnlessFailure,
} from "@red-hat-developer-hub/e2e-test-utils/utils";

const TOKEN_SECRET = "sonarqube-e2e-token";
/** Project keys that scan-job.yaml submits. */
const SCANNED_PROJECTS = ["demo", "demo-low"] as const;
type ScannedProject = (typeof SCANNED_PROJECTS)[number];
/** The SCAN_PROJECTS env entry in scan-job.yaml; replaced to rescan a subset. */
const SCAN_PROJECTS_ALL = `value: "${SCANNED_PROJECTS.join(" ")}"`;
const sonarqubeDir = path.join(import.meta.dirname, "../config/sonarqube");

/**
 * Reads the generated token. Command output stays in the child-process buffer
 * and is never written to the console. A failure is replaced so the payload
 * cannot ride along on the thrown error.
 */
export function readSonarQubeToken(namespace: string): string {
  return readSecretKey(namespace, TOKEN_SECRET, "token");
}

export async function deploySonarQube(
  k8s: KubernetesClientHelper,
  namespace: string,
): Promise<void> {
  await applyManifest(
    k8s,
    path.join(sonarqubeDir, "sonarqube.yaml"),
    namespace,
  );
  await k8s.createOrUpdateConfigMap(
    "sonarqube-scan-app",
    namespace,
    path.join(sonarqubeDir, "scan/app.js"),
  );
  await k8s.createOrUpdateConfigMap(
    "sonarqube-scan-lcov-high",
    namespace,
    path.join(sonarqubeDir, "scan/lcov-high.info"),
  );
  await k8s.createOrUpdateConfigMap(
    "sonarqube-scan-lcov-low",
    namespace,
    path.join(sonarqubeDir, "scan/lcov-low.info"),
  );

  await k8s.waitForPodsWithFailureDetection(namespace, "app=sonarqube", 300);

  const baseUrl = await waitForRoute(k8s, namespace);
  await waitForSonarUp(baseUrl);

  if (!secretExists(namespace, TOKEN_SECRET)) {
    await provisionToken(k8s, namespace, baseUrl);
  }

  await runScanJob(namespace, SCANNED_PROJECTS);

  // A finished scan Job only means the reports were uploaded. The compute
  // engine processes them afterwards, and a SonarQube restart mid-task drops
  // the task, leaving the project without measures. Lost analyses are
  // resubmitted once. A project still pending at the deadline fails setup
  // instead: rescanning would only queue more work behind it on the single
  // compute-engine worker.
  const authorization = basicAuthorization(readSonarQubeToken(namespace), "");
  const states = await waitForAnalysesProcessed(
    baseUrl,
    authorization,
    SCANNED_PROJECTS,
  );
  const lost = projectsInState(states, "lost");
  const resubmitted = new Set<ScannedProject>();
  if (lost.length > 0 && projectsInState(states, "pending").length === 0) {
    // "lost" comes only from successful API responses, so SonarQube is UP.
    await runScanJob(namespace, lost);
    const rescanned = await waitForAnalysesProcessed(
      baseUrl,
      authorization,
      lost,
    );
    for (const [projectKey, state] of rescanned) {
      states.set(projectKey, state);
      resubmitted.add(projectKey);
    }
  }
  const unusable = [...states].filter(([, state]) => state !== "processed");
  if (unusable.length > 0) {
    const details = unusable
      .map(
        ([projectKey, state]) =>
          `${projectKey} (${describeAnalysisState(state, resubmitted.has(projectKey))})`,
      )
      .join(", ");
    throw new Error(
      `SonarQube did not process a coverage analysis for project(s) ${details}`,
    );
  }
}

async function runScanJob(
  namespace: string,
  projects: readonly ScannedProject[],
): Promise<void> {
  deleteJobIfPresent(namespace);
  applyScanJob(namespace, projects);
  await waitForScanJob(namespace);
}

/** Applies scan-job.yaml with SCAN_PROJECTS narrowed to `projects`. */
function applyScanJob(
  namespace: string,
  projects: readonly ScannedProject[],
): void {
  const manifest = readFileSync(
    path.join(sonarqubeDir, "scan-job.yaml"),
    "utf8",
  );
  if (!manifest.includes(SCAN_PROJECTS_ALL)) {
    throw new Error(
      `scan-job.yaml must set SCAN_PROJECTS with \`${SCAN_PROJECTS_ALL}\``,
    );
  }
  const selected = manifest.replace(
    SCAN_PROJECTS_ALL,
    `value: "${projects.join(" ")}"`,
  );
  try {
    execFileSync("oc", ["apply", "--namespace", namespace, "-f", "-"], {
      input: selected,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(
      `Failed to apply job sonarqube-scan in namespace ${namespace}`,
      { cause: error },
    );
  }
}

/**
 * Applies one manifest file. `KubernetesClientHelper.applyManifest` is still
 * commented out in e2e-test-utils 2.2.3. Replace this body with
 * `k8s.applyManifest(filePath, namespace)` when that method ships.
 */
async function applyManifest(
  _k8s: KubernetesClientHelper,
  filePath: string,
  namespace: string,
): Promise<void> {
  await runQuietUnlessFailure`oc apply --namespace=${namespace} -f ${filePath}`;
}

async function waitForRoute(
  k8s: KubernetesClientHelper,
  namespace: string,
): Promise<string> {
  return pollForValue(
    Date.now() + 60_000,
    2_000,
    async () => {
      try {
        return await k8s.getRouteLocation(namespace, "sonarqube");
      } catch {
        return undefined;
      }
    },
    "Timed out waiting for the SonarQube route",
  );
}

async function waitForSonarUp(baseUrl: string): Promise<void> {
  await pollForValue(
    Date.now() + 300_000,
    10_000,
    async () => {
      try {
        const response = await requestSonar(
          new URL("/api/system/status", baseUrl),
          "GET",
          {},
        );
        return response.statusCode === 200 && readStatus(response.body) === "UP"
          ? true
          : undefined;
      } catch {
        return undefined;
      }
    },
    "Timed out waiting for SonarQube to report UP",
  );
}

async function provisionToken(
  k8s: KubernetesClientHelper,
  namespace: string,
  baseUrl: string,
): Promise<void> {
  const password = randomBytes(12).toString("hex");
  await changeAdminPassword(baseUrl, password);
  const token = await generateUserToken(baseUrl, password);
  try {
    await k8s.applySecretFromObject(
      TOKEN_SECRET,
      { stringData: { token } },
      namespace,
    );
  } catch {
    throw new Error(
      `Failed to store the SonarQube token in secret ${TOKEN_SECRET}`,
    );
  }
}

async function changeAdminPassword(
  baseUrl: string,
  password: string,
): Promise<void> {
  const body = new URLSearchParams({
    login: "admin",
    previousPassword: "admin",
    password,
  }).toString();
  const response = await requestSonar(
    new URL("/api/users/change_password", baseUrl),
    "POST",
    formHeaders(basicAuthorization("admin", "admin")),
    body,
  );
  if (response.statusCode !== 204 && response.statusCode !== 200) {
    throw new Error(
      `Failed to change the SonarQube admin password (HTTP ${response.statusCode})`,
    );
  }
}

async function generateUserToken(
  baseUrl: string,
  password: string,
): Promise<string> {
  const body = new URLSearchParams({ name: "scorecard-e2e" }).toString();
  const response = await requestSonar(
    new URL("/api/user_tokens/generate", baseUrl),
    "POST",
    formHeaders(basicAuthorization("admin", password)),
    body,
  );
  if (response.statusCode !== 200) {
    throw new Error(
      `Failed to create a SonarQube user token (HTTP ${response.statusCode})`,
    );
  }
  return readJsonToken(response.body);
}

function formHeaders(authorization: string): Record<string, string> {
  return {
    Authorization: authorization,
    "Content-Type": "application/x-www-form-urlencoded",
  };
}

function basicAuthorization(username: string, password: string): string {
  const credentials = `${username}:${password}`;
  return `Basic ${Buffer.from(credentials).toString("base64")}`;
}

type SonarResponse = {
  statusCode: number;
  body: string;
};

function requestSonar(
  target: URL,
  method: string,
  headers: Record<string, string>,
  body?: string,
): Promise<SonarResponse> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      target,
      {
        method,
        headers,
        rejectUnauthorized: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        response.on("end", () => {
          resolve({
            statusCode: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      reject(
        new Error(
          `SonarQube request failed (${method} ${target.pathname}: ${error.code ?? "error"})`,
        ),
      );
    });
    if (body !== undefined) {
      request.setHeader("Content-Length", Buffer.byteLength(body));
      request.write(body);
    }
    request.end();
  });
}

function readStatus(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "status" in parsed &&
      typeof parsed.status === "string"
    ) {
      return parsed.status;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readJsonToken(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("SonarQube token response was not valid JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("token" in parsed) ||
    typeof parsed.token !== "string" ||
    parsed.token.length === 0
  ) {
    throw new Error("Failed to create a SonarQube user token");
  }
  return parsed.token;
}

function deleteJobIfPresent(namespace: string): void {
  try {
    runOc([
      "delete",
      "job",
      "sonarqube-scan",
      "--namespace",
      namespace,
      "--ignore-not-found",
    ]);
  } catch (error) {
    throw new Error(
      `Failed to delete job sonarqube-scan in namespace ${namespace}`,
      { cause: error },
    );
  }
}

async function waitForScanJob(namespace: string): Promise<void> {
  await pollForValue(
    Date.now() + 300_000,
    5_000,
    () => {
      if (jobCondition(namespace, "Complete") === "True") {
        return true;
      }
      if (jobCondition(namespace, "Failed") === "True") {
        throw new Error(
          `Job sonarqube-scan failed in namespace ${namespace}. Scanner logs were not collected because they can contain the token.`,
        );
      }
      return undefined;
    },
    `Timed out waiting for job sonarqube-scan in namespace ${namespace}`,
  );
}

type AnalysisState = "processed" | "pending" | "lost";

/**
 * Waits for the compute engine to process each project and returns its final
 * state. A project still "pending" when the shared deadline passes is
 * reported as such rather than treated as lost.
 */
async function waitForAnalysesProcessed(
  baseUrl: string,
  authorization: string,
  projects: readonly ScannedProject[],
): Promise<Map<ScannedProject, AnalysisState>> {
  const deadline = Date.now() + 300_000;
  const states = new Map<ScannedProject, AnalysisState>();
  for (const projectKey of projects) {
    let state = await readAnalysisState(baseUrl, authorization, projectKey);
    while (state === "pending" && Date.now() < deadline) {
      await sleep(5_000);
      state = await readAnalysisState(baseUrl, authorization, projectKey);
    }
    states.set(projectKey, state);
  }
  return states;
}

function projectsInState(
  states: ReadonlyMap<ScannedProject, AnalysisState>,
  wanted: AnalysisState,
): ScannedProject[] {
  return [...states]
    .filter(([, state]) => state === wanted)
    .map(([projectKey]) => projectKey);
}

function describeAnalysisState(
  state: AnalysisState,
  resubmitted: boolean,
): string {
  if (state === "pending") {
    return "still queued or SonarQube not answering after 5 minutes";
  }
  const lost = "no successful analysis task or no coverage measure";
  return resubmitted ? `${lost} after resubmitting the scan` : lost;
}

async function readAnalysisState(
  baseUrl: string,
  authorization: string,
  projectKey: string,
): Promise<AnalysisState> {
  const ce = await getSonarJson(
    baseUrl,
    "/api/ce/component",
    { component: projectKey },
    authorization,
  );
  if (!isRecord(ce)) {
    // Unreachable, restarting, or not yet known (404); keep polling.
    return "pending";
  }
  if (Array.isArray(ce.queue) && ce.queue.length > 0) {
    return "pending";
  }
  if (!isRecord(ce.current) || ce.current.status !== "SUCCESS") {
    return "lost";
  }
  const measures = await getSonarJson(
    baseUrl,
    "/api/measures/component",
    { component: projectKey, metricKeys: "coverage" },
    authorization,
  );
  if (!isRecord(measures)) {
    return "pending";
  }
  return hasCoverageMeasure(measures) ? "processed" : "lost";
}

async function getSonarJson(
  baseUrl: string,
  pathname: string,
  params: Record<string, string>,
  authorization: string,
): Promise<unknown> {
  const target = new URL(pathname, baseUrl);
  target.search = new URLSearchParams(params).toString();
  let response: SonarResponse;
  try {
    response = await requestSonar(target, "GET", {
      Authorization: authorization,
    });
  } catch {
    return undefined;
  }
  // Retrying cannot fix a rejected token, for example one left in the secret
  // after a recreated pod reset SonarQube's data, so fail with the cause.
  if (response.statusCode === 401 || response.statusCode === 403) {
    throw new Error(
      `SonarQube rejected the token from secret ${TOKEN_SECRET} (HTTP ${response.statusCode} from ${pathname}). If the SonarQube pod was recreated, its data was reset; delete the secret so setup provisions a new token.`,
    );
  }
  if (response.statusCode !== 200) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(response.body);
    return parsed;
  } catch {
    return undefined;
  }
}

function hasCoverageMeasure(body: Record<string, unknown>): boolean {
  const component = body.component;
  if (!isRecord(component) || !Array.isArray(component.measures)) {
    return false;
  }
  return component.measures.some(
    (measure: unknown) =>
      isRecord(measure) &&
      measure.metric === "coverage" &&
      typeof measure.value === "string",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function pollForValue<T>(
  deadline: number,
  intervalMs: number,
  attempt: () => Promise<T | undefined> | T | undefined,
  timeoutMessage: string,
): Promise<T> {
  const value = await attempt();
  if (value !== undefined) {
    return value;
  }
  if (Date.now() >= deadline) {
    throw new Error(timeoutMessage);
  }
  await sleep(intervalMs);
  return pollForValue(deadline, intervalMs, attempt, timeoutMessage);
}

function jobCondition(namespace: string, type: "Complete" | "Failed"): string {
  try {
    return runOc([
      "get",
      "job",
      "sonarqube-scan",
      "--namespace",
      namespace,
      "-o",
      `jsonpath={.status.conditions[?(@.type=="${type}")].status}`,
    ]);
  } catch {
    return "";
  }
}

function secretExists(namespace: string, name: string): boolean {
  try {
    runOc(["get", "secret", name, "--namespace", namespace, "-o", "name"]);
    return true;
  } catch {
    return false;
  }
}

function readSecretKey(namespace: string, name: string, key: string): string {
  let encoded: string;
  try {
    encoded = runOc([
      "get",
      "secret",
      name,
      "--namespace",
      namespace,
      "-o",
      `jsonpath={.data.${key}}`,
    ]);
  } catch {
    throw new Error(
      `Failed to read key ${key} from secret ${name} in namespace ${namespace}`,
    );
  }
  const value = Buffer.from(encoded, "base64").toString("utf8");
  if (value.length === 0) {
    throw new Error(`Secret ${name} key ${key} is empty`);
  }
  return value;
}

function runOc(args: readonly string[]): string {
  return execFileSync("oc", [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
