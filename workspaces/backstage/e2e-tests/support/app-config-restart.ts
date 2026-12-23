import type { RHDHDeployment } from "@red-hat-developer-hub/e2e-test-utils/rhdh";
import { test } from "@red-hat-developer-hub/e2e-test-utils/test";
import { $ } from "@red-hat-developer-hub/e2e-test-utils/utils";

export type AppConfig = Record<string, unknown>;

/**
 * Budget for a test that restarts RHDH, including one recovery:
 * scale-down (120s) + rollout (300s) + pod delete (120s) + rollout (300s),
 * plus up to 120s of catalog re-ingestion, login and fixture teardown. The rest
 * is slack for waitUntilReady, which is quick once the rollout has completed.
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
    // The replacement pod can stay stuck past the timeout (e.g.
    // install-dynamic-plugins failed on a transient registry error and kubelet
    // cannot recreate the init container: Init:CreateContainerError). Record why,
    // since a passing run keeps no diagnostics, then delete it so the ReplicaSet
    // creates a new one. Scaling to 0 again would race the operator, which
    // restores the replica count.
    const description = `[${namespace}] rollout of ${deployment} did not complete; recreating the pod once`;
    console.warn(description);
    test.info().annotations.push({ type: "rollout-recovery", description });
    await $`oc describe pod -l ${podSelector} -n ${namespace} || true`;
    await $`oc logs -l ${podSelector} -n ${namespace} -c install-dynamic-plugins --tail=50 || true`;
    await $`oc delete pod -l ${podSelector} -n ${namespace} --timeout=120s`;
    await $`oc rollout status deployment/${deployment} -n ${namespace} --timeout=300s`;
  }
  await rhdh.waitUntilReady();
}
