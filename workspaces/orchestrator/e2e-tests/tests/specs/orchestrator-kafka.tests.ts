import { expect, test } from "@red-hat-developer-hub/e2e-test-utils/test";
import { AuthApiHelper } from "@red-hat-developer-hub/e2e-test-utils/helpers";
import {
  TLS_GROUPS,
  resolvedKeyExchangeGroup,
  runOpensslSClientFromRhdhPod,
} from "@red-hat-developer-hub/e2e-test-utils/pqc";
import {
  PRIMARY_USER,
  configureOrchestratorKafka,
  createOrchestratorPO,
  createRoleWithPolicies,
  deleteRoleAndPolicies,
  deployLockFlowWorkflow,
  globalWorkflowPolicies,
  type PolicySpec,
} from "../support/utils/test-helpers.js";
import { waitForKafkaPeerReady } from "../support/utils/kafka/deployment.js";
import { createDataIndexGuard } from "../support/utils/orchestrator-workflow-helpers.js";

const ensureDataIndexOrSkip = createDataIndexGuard();

const KAFKA_RBAC_ROLE = "role:default/kafkaRunAsEventTest";

function kafkaRbacPolicies(): PolicySpec[] {
  return [
    ...globalWorkflowPolicies("allow", "allow"),
    // Event-triggered runs often lack initiator ownership; need admin view to open the instance.
    {
      permission: "orchestrator.instanceAdminView",
      policy: "read",
      effect: "allow",
    },
  ];
}

/**
 * L4b: Kafka + lock-flow Run as Event.
 * Runs in both the PR e2e check and the nightly lanes.
 */
export function registerOrchestratorKafkaTests(): void {
  test.describe("Kafka Run as Event", () => {
    test.describe.configure({ timeout: 3_600_000 });

    test.beforeAll(async ({ rhdh }, testInfo) => {
      await test.runOnce(
        `orchestrator-kafka-setup-${testInfo.project.name}`,
        async () => {
          const namespace = rhdh.deploymentConfig.namespace;
          const bootstrap = await configureOrchestratorKafka(
            namespace,
            rhdh.deploymentConfig.method,
          );
          await deployLockFlowWorkflow(namespace, bootstrap);
        },
      );
    });

    // Hub pod -> broker over a dedicated openssl socket. The Deployment
    // restricts the broker's JSSE groups to x25519_mlkem768 (KAFKA_OPTS), so
    // any successful TLS client - including the plugin's own Kafka socket -
    // negotiated hybrid ML-KEM. The next test pins that restriction down.
    test("Kafka peer negotiates a Post-Quantum (PQC) TLS 1.3 handshake with the hub pod", ({
      rhdh,
    }) => {
      const namespace = rhdh.deploymentConfig.namespace;
      // Strimzi operator creates "my-cluster-kafka-bootstrap" service
      const host = `my-cluster-kafka-bootstrap.${namespace}.svc`;
      const port = 9093;
      const group = TLS_GROUPS.hybrid;

      const tlsInfo = runOpensslSClientFromRhdhPod({
        namespace,
        host,
        port,
        group,
        method: rhdh.deploymentConfig.method,
      });
      const negotiated = resolvedKeyExchangeGroup(tlsInfo);

      console.warn(`[Kafka-PQC] target=${host}:${port} group=${group}`);
      console.warn(`[Kafka-PQC] Protocol: ${tlsInfo.protocol ?? "unknown"}`);
      console.warn(`[Kafka-PQC] Key exchange: ${negotiated ?? "unknown"}`);

      expect(
        tlsInfo.hasHandshakeError,
        `PQC TLS 1.3 handshake to Kafka on port ${port} failed for group ${group}:\n${tlsInfo.raw}`,
      ).toBe(false);
      expect(tlsInfo.protocol).toMatch(/TLSv1\.3/iu);
      expect(negotiated?.toLowerCase()).toBe(group.toLowerCase());
    });

    // The broker must not accept a classical-only handshake. Without this a
    // passing Run as Event would not prove the plugin's Kafka socket used the
    // hybrid group; with it, a classical fallback fails the handshake here and
    // in the plugin connection.
    test("Kafka peer rejects a classical-only TLS 1.3 key exchange", ({
      rhdh,
    }) => {
      const namespace = rhdh.deploymentConfig.namespace;
      // Strimzi operator creates "my-cluster-kafka-bootstrap" service
      const host = `my-cluster-kafka-bootstrap.${namespace}.svc`;
      const port = 9093;
      const group = TLS_GROUPS.classical;

      const tlsInfo = runOpensslSClientFromRhdhPod({
        namespace,
        host,
        port,
        group,
        method: rhdh.deploymentConfig.method,
      });

      console.warn(
        `[Kafka-PQC] classical probe group=${group} handshakeFailed=${tlsInfo.hasHandshakeError} negotiated=${tlsInfo.negotiatedGroup ?? "none"}`,
      );
      console.warn(`[Kafka-PQC] classical probe raw:\n${tlsInfo.raw}`);

      // hasHandshakeError is the primary signal, but openssl 3.5 can return
      // a Protocol line with Cipher NONE / group <NULL> and the alert only on
      // stderr, so the helper may miss it. Treat any non-classical negotiation
      // as a rejection: the broker must not complete a classical handshake.
      const classicalAccepted =
        !tlsInfo.hasHandshakeError &&
        tlsInfo.negotiatedGroup?.toLowerCase() === group.toLowerCase();

      expect(
        classicalAccepted,
        `Kafka on port ${port} accepted a classical-only handshake for group ${group}; the broker must be hybrid-only:\n${tlsInfo.raw}`,
      ).toBe(false);
    });

    // The bootstrap is the SSL listener (9093), so this also proves the plugin's
    // TLS connection reaches the broker, and - because the broker only enables
    // the hybrid group - that this connection negotiated hybrid ML-KEM.
    // Assertions live in OrchestratorPO.runLockFlowAsEvent / verifyEventTriggeredOrRunVisible.
    // eslint-disable-next-line playwright/expect-expect
    test("Run lock-flow as Event and verify trigger", async ({
      page,
      rhdh,
      loginHelper,
      uiHelper,
    }, testInfo) => {
      test.setTimeout(600_000);
      const orchestratorPo = createOrchestratorPO(page, uiHelper);
      await loginHelper.loginAsKeycloakUser();
      await ensureDataIndexOrSkip(testInfo.project.name, test);

      const apiToken = await new AuthApiHelper(page).getToken();
      await deleteRoleAndPolicies(apiToken, KAFKA_RBAC_ROLE);
      await createRoleWithPolicies(
        apiToken,
        KAFKA_RBAC_ROLE,
        [PRIMARY_USER],
        kafkaRbacPolicies(),
      );
      try {
        await orchestratorPo.runLockFlowAsEvent({
          waitForBrokerReady: () =>
            waitForKafkaPeerReady(rhdh.deploymentConfig.namespace),
        });
      } finally {
        await deleteRoleAndPolicies(apiToken, KAFKA_RBAC_ROLE);
      }
    });
  });
}
