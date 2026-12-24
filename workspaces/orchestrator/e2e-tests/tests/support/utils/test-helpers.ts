import { request } from "@playwright/test";
import {
  test,
  expect,
  Browser,
  TestInfo,
  Page,
} from "@red-hat-developer-hub/e2e-test-utils/test";
import {
  setupBrowser,
  LoginHelper,
  UIhelper,
  AuthApiHelper,
  RbacApiHelper,
  Policy,
  Response,
} from "@red-hat-developer-hub/e2e-test-utils/helpers";
import { OrchestratorPO } from "../pages/orchestrator-po.js";

export {
  configureOrchestratorLoki,
  waitForLokiWorkflowLogs,
} from "./orchestrator-loki-helpers.js";
export { configureOrchestratorKafka } from "./orchestrator-kafka-helpers.js";
export {
  deployLockFlowWorkflow,
  deploySonataflow,
  prepareRhdhHelmRedeploy,
  runOc,
  logOrchestratorDeployFailureDiagnostics,
} from "./workflow-deployment-helpers.js";
export { patchHttpbin, cleanupAfterTest } from "./cluster-helpers.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PRIMARY_USER = `user:default/${process.env.PRIMARY_TEST_USER || "test1"}`;
export const SECONDARY_USER = `user:default/${process.env.SECONDARY_TEST_USER || "test2"}`;

export const BASELINE_ROLE_NAME = "role:default/orchestrator-baseline";

const GREETING_COMPONENT_LOCATION =
  "https://github.com/testetson22/greeting_54mjks/blob/main/templates/greeting/skeleton/catalog-info.yaml";

// ---------------------------------------------------------------------------
// RBAC helpers
// ---------------------------------------------------------------------------

export const GREETING_WORKFLOW_ID = "greeting";

export type PolicySpec = {
  permission: string;
  policy: string;
  effect: string;
};

export type WorkflowConditionAction = "read" | "update";

export type NamedPermissionMapping = {
  name: string;
  action: WorkflowConditionAction;
};

export type WorkflowConditionSpec = {
  permissionMapping: WorkflowConditionAction[];
  workflowIds: string[];
};

/** REST POST/PUT reject action-only strings; map actions to permission names. */
const ORCHESTRATOR_PERMISSION_BY_ACTION: Record<
  WorkflowConditionAction,
  string
> = {
  read: "orchestrator.workflow",
  update: "orchestrator.workflow.use",
};

type PermissionMappingEntry = string | NamedPermissionMapping;

type RoleConditionRecord = {
  id?: number | string;
  roleEntityRef?: string;
  permissionMapping?: PermissionMappingEntry[];
  conditions?: RoleConditionCriteria;
};

type RoleConditionCriteria = {
  rule?: string;
  params?: {
    workflowIds?: string[];
  };
  anyOf?: RoleConditionCriteria[];
  allOf?: RoleConditionCriteria[];
};

export function globalWorkflowPolicies(
  readEffect: "allow" | "deny",
  useEffect: "allow" | "deny",
): PolicySpec[] {
  return [
    {
      permission: "orchestrator.workflow",
      policy: "read",
      effect: readEffect,
    },
    {
      permission: "orchestrator.workflow.use",
      policy: "update",
      effect: useEffect,
    },
  ];
}

export function greetingWorkflowConditions(
  readEffect: "allow" | "deny",
  useEffect: "allow" | "deny",
): WorkflowConditionSpec[] {
  const permissionMapping: WorkflowConditionAction[] = [];
  if (readEffect === "allow") {
    permissionMapping.push("read");
  }
  if (useEffect === "allow") {
    permissionMapping.push("update");
  }
  if (permissionMapping.length === 0) {
    return [];
  }
  return [
    {
      permissionMapping,
      workflowIds: [GREETING_WORKFLOW_ID],
    },
  ];
}

function toNamedPermissionMapping(
  mapping: WorkflowConditionAction[],
): NamedPermissionMapping[] {
  return mapping.map((action) => ({
    name: ORCHESTRATOR_PERMISSION_BY_ACTION[action],
    action,
  }));
}

function permissionMappingActions(
  mapping: PermissionMappingEntry[] | undefined,
): string[] {
  if (!mapping) {
    return [];
  }
  return mapping
    .map((entry) => (typeof entry === "string" ? entry : entry.action))
    .filter((action): action is string => Boolean(action));
}

export function roleApiName(roleName: string): string {
  return roleName.replace("role:", "").replace("default/", "");
}

export function buildPolicies(roleName: string, specs: PolicySpec[]) {
  return specs.map((spec) => ({ entityReference: roleName, ...spec }));
}

function permissionApiUrl(): string {
  return `${process.env.RHDH_BASE_URL}/api/permission/`;
}

async function listRoleConditions(
  rbacApi: RbacApiHelper,
  roleName: string,
): Promise<RoleConditionRecord[]> {
  const response = await rbacApi.getConditions();
  if (!response.ok()) {
    return [];
  }
  const body: unknown = await response.json();
  const all = Array.isArray(body) ? (body as RoleConditionRecord[]) : [];
  return all.filter((condition) => condition.roleEntityRef === roleName);
}

function collectWorkflowIds(
  criteria: RoleConditionCriteria | undefined,
): string[] {
  if (!criteria) {
    return [];
  }
  if (Array.isArray(criteria.params?.workflowIds)) {
    return criteria.params.workflowIds;
  }
  const nested = [...(criteria.anyOf ?? []), ...(criteria.allOf ?? [])];
  return nested.flatMap((item) => collectWorkflowIds(item));
}

function conditionMatchesSpec(
  actual: RoleConditionRecord,
  expected: WorkflowConditionSpec,
): boolean {
  const actualActions = permissionMappingActions(actual.permissionMapping);
  if (
    actualActions.length !== expected.permissionMapping.length ||
    !expected.permissionMapping.every((action) =>
      actualActions.includes(action),
    )
  ) {
    return false;
  }
  const workflowIds = collectWorkflowIds(actual.conditions);
  return (
    workflowIds.length === expected.workflowIds.length &&
    expected.workflowIds.every((workflowId) => workflowIds.includes(workflowId))
  );
}

export async function createOrchestratorWorkflowConditions(
  apiToken: string,
  roleName: string,
  specs: WorkflowConditionSpec[],
): Promise<void> {
  if (specs.length === 0) {
    return;
  }
  // RbacApiHelper can list/delete conditions but has no create method.
  const context = await request.newContext({
    baseURL: permissionApiUrl(),
    extraHTTPHeaders: {
      Accept: "application/json",
      Authorization: `Bearer ${apiToken}`,
    },
  });
  try {
    for (const spec of specs) {
      const response = await context.post("roles/conditions", {
        data: {
          result: "CONDITIONAL",
          roleEntityRef: roleName,
          pluginId: "orchestrator",
          resourceType: "orchestrator-workflow",
          // REST API requires {name, action}; action-only is YAML/provider only.
          permissionMapping: toNamedPermissionMapping(spec.permissionMapping),
          conditions: {
            rule: "IS_ALLOWED_WORKFLOW_ID",
            resourceType: "orchestrator-workflow",
            params: { workflowIds: spec.workflowIds },
          },
        },
      });
      if (!response.ok()) {
        throw new Error(
          `Failed to create conditional policy for ${roleName}: ${response.status()} ${await response.text()}`,
        );
      }
    }
  } finally {
    await context.dispose();
  }
}

export async function createRoleWithPolicies(
  apiToken: string,
  roleName: string,
  memberReferences: string[],
  policySpecs: PolicySpec[],
  conditionSpecs: WorkflowConditionSpec[] = [],
): Promise<void> {
  const rbacApi = await RbacApiHelper.build(apiToken);
  const rolePostResponse = await rbacApi.createRoles({
    memberReferences,
    name: roleName,
  });
  expect(rolePostResponse.ok()).toBeTruthy();
  if (policySpecs.length > 0) {
    const policyPostResponse = await rbacApi.createPolicies(
      buildPolicies(roleName, policySpecs),
    );
    expect(policyPostResponse.ok()).toBeTruthy();
  }
  await createOrchestratorWorkflowConditions(
    apiToken,
    roleName,
    conditionSpecs,
  );
}

export async function verifyRoleWithPolicies(
  apiToken: string,
  roleName: string,
  expectedMembers: string[],
  expectedPolicies: PolicySpec[],
  expectedConditions: WorkflowConditionSpec[] = [],
): Promise<void> {
  const rbacApi = await RbacApiHelper.build(apiToken);

  const rolesResponse = await rbacApi.getRoles();
  expect(rolesResponse.ok()).toBeTruthy();

  const roles = await rolesResponse.json();
  const workflowRole = roles.find(
    (role: { name: string; memberReferences: string[] }) =>
      role.name === roleName,
  );
  expect(workflowRole).toBeDefined();
  for (const member of expectedMembers) {
    expect(workflowRole?.memberReferences).toContain(member);
  }

  if (expectedPolicies.length > 0) {
    const policiesResponse = await rbacApi.getPoliciesByRole(
      roleApiName(roleName),
    );
    expect(policiesResponse.ok()).toBeTruthy();

    const policies = await policiesResponse.json();
    expect(policies).toHaveLength(expectedPolicies.length);

    for (const expectedPolicy of expectedPolicies) {
      const actualPolicy = policies.find(
        (policy: { permission: string; policy: string; effect: string }) =>
          policy.permission === expectedPolicy.permission &&
          policy.policy === expectedPolicy.policy,
      );
      expect(actualPolicy).toBeDefined();
      expect(actualPolicy.effect).toBe(expectedPolicy.effect);
    }
  }

  const roleConditions = await listRoleConditions(rbacApi, roleName);
  expect(roleConditions).toHaveLength(expectedConditions.length);
  for (const expectedCondition of expectedConditions) {
    expect(
      roleConditions.some((condition) =>
        conditionMatchesSpec(condition, expectedCondition),
      ),
    ).toBeTruthy();
  }
}

export const TEMPLATE_PERMISSION_BASE_POLICIES: PolicySpec[] = [
  { permission: "catalog-entity", policy: "read", effect: "allow" },
  { permission: "catalog.entity.create", policy: "create", effect: "allow" },
  { permission: "catalog.entity.delete", policy: "delete", effect: "allow" },
  { permission: "catalog.location.read", policy: "read", effect: "allow" },
  { permission: "catalog.location.create", policy: "create", effect: "allow" },
  { permission: "catalog.location.delete", policy: "delete", effect: "allow" },
  {
    permission: "scaffolder.action.execute",
    policy: "use",
    effect: "allow",
  },
  { permission: "scaffolder.task.create", policy: "create", effect: "allow" },
  { permission: "scaffolder.task.read", policy: "read", effect: "allow" },
  {
    permission: "scaffolder.template.parameter.read",
    policy: "read",
    effect: "allow",
  },
  {
    permission: "scaffolder.template.step.read",
    policy: "read",
    effect: "allow",
  },
];

const BASELINE_POLICY_SPECS: PolicySpec[] = [
  { permission: "orchestrator.workflow", policy: "read", effect: "allow" },
  {
    permission: "orchestrator.workflow.use",
    policy: "update",
    effect: "allow",
  },
  ...TEMPLATE_PERMISSION_BASE_POLICIES,
];

async function createBaselineRoleViaApi(browser: Browser): Promise<void> {
  if (!process.env.RHDH_BASE_URL?.trim()) {
    throw new Error(
      "RHDH_BASE_URL is not set — deploy RHDH in this worker before baseline RBAC setup (withTempPage needs a live hub URL).",
    );
  }
  await withTempPage(browser, async (page) => {
    const loginHelper = new LoginHelper(page);
    await loginHelper.loginAsKeycloakUser();
    const token = await getTokenWithRetry(page);
    await deleteRoleAndPolicies(token, BASELINE_ROLE_NAME);
    await createRoleWithPolicies(
      token,
      BASELINE_ROLE_NAME,
      [PRIMARY_USER],
      BASELINE_POLICY_SPECS,
    );
  });
}

async function withTempPage(
  browser: Browser,
  fn: (page: Awaited<ReturnType<typeof browser.newPage>>) => Promise<void>,
): Promise<void> {
  const context = await browser.newContext({
    baseURL: process.env.RHDH_BASE_URL,
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  try {
    await fn(page);
  } finally {
    await context.close();
  }
}

/**
 * AuthApiHelper.getToken() makes a single /api/auth/oidc/refresh request with
 * no retry, so a transient connection reset (e.g. "socket hang up" during an
 * OpenShift router reload) would fail the whole test or hook. Retries any
 * failure for up to 30s; a permanent one, such as a 401, is reported after that.
 */
export async function getTokenWithRetry(page: Page): Promise<string> {
  let token = "";
  await expect(async () => {
    token = await new AuthApiHelper(page).getToken();
  }).toPass({ intervals: [1_000, 2_000, 5_000], timeout: 30_000 });
  return token;
}

export async function setupAuthenticatedPage(
  browser: Browser,
  testInfo: TestInfo,
): Promise<{
  page: Page;
  uiHelper: UIhelper;
  loginHelper: LoginHelper;
  apiToken: string;
}> {
  const { page } = await setupBrowser(browser, testInfo);
  const uiHelper = new UIhelper(page);
  const loginHelper = new LoginHelper(page);
  await loginHelper.loginAsKeycloakUser();
  const apiToken = await getTokenWithRetry(page);
  return { page, uiHelper, loginHelper, apiToken };
}

export function createOrchestratorPO(
  page: Page,
  uiHelper: UIhelper,
): OrchestratorPO {
  return new OrchestratorPO(page, uiHelper);
}

export async function waitForScaffolderTerminalState(
  page: Page,
  timeoutMs = 120_000,
): Promise<void> {
  const completed = page.getByText(/Completed|succeeded|finished/i);
  const conflictError = page.getByText(/409 Conflict/i);
  const startOver = page.getByRole("button", { name: "Start Over" });
  await completed
    .or(conflictError)
    .or(startOver)
    .first()
    .waitFor({ state: "visible", timeout: timeoutMs });
}

export async function clickCreateAndWaitForScaffolderTerminalState(
  page: Page,
  timeoutMs = 120_000,
): Promise<void> {
  const createButton = page.getByRole("button", { name: /Create/i });
  await createButton.waitFor({ state: "visible", timeout: 10_000 });
  await createButton.click();
  await waitForScaffolderTerminalState(page, timeoutMs);
}

export async function deleteRoleAndPolicies(
  apiToken: string,
  roleName: string,
): Promise<void> {
  const rbacApi = await RbacApiHelper.build(apiToken);
  const apiName = roleApiName(roleName);
  try {
    const conditions = await listRoleConditions(rbacApi, roleName);
    for (const condition of conditions) {
      if (condition.id == null) {
        continue;
      }
      await rbacApi.deleteCondition(String(condition.id));
    }
  } catch {
    // conditions may not exist yet
  }
  try {
    const policiesResponse = await rbacApi.getPoliciesByRole(apiName);
    if (policiesResponse.ok()) {
      const policies =
        await Response.removeMetadataFromResponse(policiesResponse);
      await rbacApi.deletePolicy(apiName, policies as Policy[]);
    }
    await rbacApi.deleteRole(apiName);
  } catch {
    // role may not exist yet
  }
}

export async function ensureBaselineRole(
  browser: Browser,
  testInfo: TestInfo,
): Promise<void> {
  await test.runOnce(`rbac-baseline-setup-${testInfo.project.name}`, () =>
    createBaselineRoleViaApi(browser),
  );
}

/** Re-applies baseline after Orchestrator RBAC tests call removeBaselineRole. */
export async function restoreBaselineRole(
  browser: Browser,
  testInfo: TestInfo,
): Promise<void> {
  await test.runOnce(`rbac-baseline-restore-${testInfo.project.name}`, () =>
    createBaselineRoleViaApi(browser),
  );
}

export async function removeBaselineRole(
  browser: Browser,
  testInfo: TestInfo,
): Promise<void> {
  await test.runOnce(
    `rbac-baseline-cleanup-${testInfo.project.name}`,
    async () => {
      await withTempPage(browser, async (page) => {
        const loginHelper = new LoginHelper(page);
        await loginHelper.loginAsKeycloakUser();
        const token = await getTokenWithRetry(page);
        await deleteRoleAndPolicies(token, BASELINE_ROLE_NAME);

        const rbacApi = await RbacApiHelper.build(token);
        const verifyResponse = await rbacApi.getRoles();
        if (verifyResponse.ok()) {
          const roles = await verifyResponse.json();
          const found = roles.find(
            (r: { name: string }) => r.name === BASELINE_ROLE_NAME,
          );
          if (found) {
            console.warn(
              "[rbac-baseline] WARNING: Baseline role was NOT removed successfully!",
            );
          }
        }
      });
    },
  );
}

// ---------------------------------------------------------------------------
// Catalog cleanup
// ---------------------------------------------------------------------------

export async function cleanupGreetingComponentEntity(
  apiToken: string,
): Promise<void> {
  const context = await request.newContext({
    extraHTTPHeaders: { Authorization: `Bearer ${apiToken}` },
  });
  try {
    const locationsUrl = `${process.env.RHDH_BASE_URL}/api/catalog/locations`;
    const response = await context.get(locationsUrl, { maxRetries: 2 });
    if (!response.ok()) {
      throw new Error(`Catalog location lookup failed: ${response.status()}`);
    }

    const locations: unknown = await response.json();
    if (!Array.isArray(locations)) {
      throw new TypeError(
        "Catalog location lookup returned an invalid response",
      );
    }
    const locationId = (
      locations as Array<{
        data?: { id?: string; target?: string };
      }>
    ).find((location) => location.data?.target === GREETING_COMPONENT_LOCATION)
      ?.data?.id;
    if (!locationId) return;

    const deletion = await context.delete(`${locationsUrl}/${locationId}`);
    if (!deletion.ok()) {
      throw new Error(`Catalog location deletion failed: ${deletion.status()}`);
    }
  } finally {
    await context.dispose();
  }
}
