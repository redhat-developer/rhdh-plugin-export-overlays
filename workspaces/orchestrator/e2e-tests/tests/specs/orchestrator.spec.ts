import { test } from "@red-hat-developer-hub/e2e-test-utils/test";
import {
  configureOrchestratorLoki,
  deploySonataflow,
  logOrchestratorDeployFailureDiagnostics,
  prepareRhdhHelmRedeploy,
} from "../support/utils/test-helpers.js";
import { registerOrchestratorWorkflowTests } from "./orchestrator.tests.js";
import { registerOrchestratorRbacTests } from "./orchestrator-rbac.tests.js";
import { registerUiPropsTestWorkflowTests } from "./ui-props-test-workflow.tests.js";
import { registerOrchestratorKafkaTests } from "./orchestrator-kafka.tests.js";

function skipOrchestratorDeploy(): boolean {
  return process.env.SKIP_ORCHESTRATOR_DEPLOY === "true";
}

// Layer 4b: SonataFlow / OSL + published OCI artifact.
test.describe("Orchestrator", () => {
  test.skip(
    process.env.INSTALLATION_METHOD === "operator",
    "Operator default dynamic-plugins-root volume (2Gi) is too small for the current catalog-index plugins: install-dynamic-plugins fails with ENOSPC (operator-dynamic-plugins-root-enospc)",
  );

  test.describe.configure({ timeout: 3_600_000 });

  test.beforeAll(async ({ rhdh }, testInfo) => {
    await test.runOnce(
      `orchestrator-setup-${testInfo.project.name}`,
      async () => {
        const project = rhdh.deploymentConfig.namespace;

        // Local/dev: skip Loki + full redeploy when substrate is already live.
        // Use after a prior successful (or manually healed) deploy: SKIP_ORCHESTRATOR_DEPLOY=true
        if (skipOrchestratorDeploy()) {
          console.warn(
            "[orchestrator-setup] SKIP_ORCHESTRATOR_DEPLOY=true — skipping deploySonataflow/Loki/RHDH redeploy",
          );
          if (!process.env.RHDH_BASE_URL?.trim()) {
            throw new Error(
              "SKIP_ORCHESTRATOR_DEPLOY=true requires RHDH_BASE_URL to be set",
            );
          }
          process.env.SONATAFLOW_DATA_INDEX_URL =
            process.env.SONATAFLOW_DATA_INDEX_URL?.trim() ||
            `http://sonataflow-platform-data-index-service.${project}.svc.cluster.local`;
          process.env.LOKI_BASE_URL =
            process.env.LOKI_BASE_URL?.trim() ||
            "http://logging-loki-gateway-http.openshift-logging.svc.cluster.local:8080";
          return;
        }

        await rhdh.configure({ auth: "keycloak" });
        try {
          await deploySonataflow(project);
        } catch (err) {
          logOrchestratorDeployFailureDiagnostics(project);
          throw err;
        }
        process.env.SONATAFLOW_DATA_INDEX_URL = `http://sonataflow-platform-data-index-service.${project}.svc.cluster.local`;
        await configureOrchestratorLoki(project);
        try {
          await prepareRhdhHelmRedeploy(project);
          // deploy() replaces the hook budget with its own timeout, which a
          // fresh cluster needs: operators, Knative and workflow deploys run
          // before RHDH comes up.
          await rhdh.deploy({ timeout: 3_000_000 });
        } catch (err) {
          logOrchestratorDeployFailureDiagnostics(project);
          throw err;
        }
      },
    );
    testInfo.annotations.push({
      type: "component",
      description: "orchestrator",
    });
  });

  registerOrchestratorWorkflowTests();
  registerOrchestratorRbacTests();
  registerUiPropsTestWorkflowTests();
  registerOrchestratorKafkaTests();
});
