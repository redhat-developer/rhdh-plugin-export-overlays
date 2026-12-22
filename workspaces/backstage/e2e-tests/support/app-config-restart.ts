import type { RHDHDeployment } from "@red-hat-developer-hub/e2e-test-utils/rhdh";
import { test } from "@red-hat-developer-hub/e2e-test-utils/test";
import { $ } from "@red-hat-developer-hub/e2e-test-utils/utils";

export type AppConfig = Record<string, unknown>;

/**
 * Budget for a test that restarts RHDH, including one recovery:
 * scale-down (120s) + rollout (300s) + pod delete (120s) + rollout (300s),
 * plus up to 120s of catalog re-ingestion, login and fixture teardown.
 */
const RESTART_TEST_TIMEOUT_MS = 1_200_000;

/**
 * Mid-suite app-config update (e.g. switching sign-in resolvers). Restarts RHDH
 * with scaleDownAndRestart, waits for the rollout, then for waitUntilReady.
 * Raises the timeout of the running test to cover one stalled rollout.
 *
 * @see https://redhat-developer.github.io/rhdh-e2e-test-utils/api/deployment/rhdh-deployment.html#scaledownandrestart
 */
export async function applyAppConfigAndRestart(
  rhdh: RHDHDeployment,
  appConfig: AppConfig,
): Promise<void> {
  test.setTimeout(RESTART_TEST_TIMEOUT_MS);

  const { namespace, method } = rhdh.deploymentConfig;
  const [deployment, podSelector] =
    method === "operator"
      ? [
          "backstage-developer-hub",
          "rhdh.redhat.com/app=backstage-developer-hub",
        ]
      : [
          "redhat-developer-hub",
          "app.kubernetes.io/instance=redhat-developer-hub,app.kubernetes.io/component=backstage",
        ];

  await rhdh.k8sClient.applyConfigMapFromObject(
    "app-config-rhdh",
    appConfig,
    namespace,
  );
  await rhdh.scaleDownAndRestart();

  // waitUntilReady() is true while the old pod still serves; gate on rollout completion.
  try {
    await $`oc rollout status deployment/${deployment} -n ${namespace} --timeout=300s`;
  } catch {
    // The replacement pod can get stuck for good (e.g. install-dynamic-plugins
    // failed on a transient registry error and kubelet cannot recreate the init
    // container: Init:CreateContainerError). Delete it once so the ReplicaSet
    // creates a new one. Scaling to 0 again would race the operator, which
    // restores the replica count.
    console.warn(
      `[${namespace}] rollout of ${deployment} stalled; recreating the pod`,
    );
    await $`oc get pods -l ${podSelector} -n ${namespace} -o wide || true`;
    await $`oc logs -l ${podSelector} -n ${namespace} -c install-dynamic-plugins --tail=50 || true`;
    await $`oc delete pod -l ${podSelector} -n ${namespace} --timeout=120s`;
    await $`oc rollout status deployment/${deployment} -n ${namespace} --timeout=300s`;
  }
  await rhdh.waitUntilReady();
}
