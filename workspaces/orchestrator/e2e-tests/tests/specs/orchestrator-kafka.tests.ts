import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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

function ocBin(): string {
  const candidates = [
    process.env.OC_PATH,
    "/usr/local/bin/oc",
    "/usr/bin/oc",
  ].filter((p): p is string => Boolean(p));
  const found = candidates.find((p) => existsSync(p));
  if (!found) throw new Error("oc not found; set OC_PATH");
  return found;
}

function getRhdhPodName(namespace: string, method?: string): string {
  const selectors =
    method === "operator"
      ? ["rhdh.redhat.com/app=backstage-developer-hub"]
      : method === "helm"
        ? ["app.kubernetes.io/name=developer-hub"]
        : [
            "app.kubernetes.io/name=developer-hub",
            "rhdh.redhat.com/app=backstage-developer-hub",
          ];
  for (const sel of selectors) {
    const [name] = execFileSync(
      ocBin(),
      [
        "get",
        "pod",
        "-n",
        namespace,
        "-l",
        sel,
        "-o",
        "jsonpath={.items[*].metadata.name}",
      ],
      { encoding: "utf-8" },
    )
      .split(/\s+/)
      .filter(Boolean);
    if (name) return name;
  }
  throw new Error(`No RHDH hub pod in ${namespace}`);
}

function runNodeTlsConnectFromRhdhPod(opts: {
  namespace: string;
  host: string;
  port: number;
  ecdhCurve: string;
  method?: string;
}): { stdout: string; stderr: string; exitCode: number } {
  const podName = getRhdhPodName(opts.namespace, opts.method);
  const nodeScript = `
const tls=require('tls');
const s=tls.connect({host:'${opts.host}',port:${opts.port},rejectUnauthorized:false,ecdhCurve:'${opts.ecdhCurve}'},()=>{
  const info=s.getEphemeralKeyInfo();
  console.log('CONNECTED cipher='+s.getCipher().name+' proto='+s.getProtocol()+' kex='+(info?info.name+':'+info.type:'none'));
  s.end(); process.exit(0);
});
s.on('error',e=>{ console.error('ERROR '+e.message+' code='+e.code); process.exit(1); });
setTimeout(()=>{ console.error('TIMEOUT'); process.exit(2); },8000);
`;
  try {
    const stdout = execFileSync(
      ocBin(),
      ["exec", "-n", opts.namespace, podName, "--", "node", "-e", nodeScript],
      { encoding: "utf-8", timeout: 15_000 },
    );
    return { stdout, stderr: "", exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return {
      stdout: (e.stdout ?? "").toString(),
      stderr: (e.stderr ?? "").toString(),
      exitCode: e.status ?? 1,
    };
  }
}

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
      const host = `kafka-pq.${namespace}.svc`;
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
      const host = `kafka-pq.${namespace}.svc`;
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

    // Node-level fallback: same as the plugin's kafkajs socket (Node 24 / OpenSSL 3.5).
    // With broker hybrid-only, a classical ecdhCurve must fail; hybrid must succeed.
    test("Kafka peer rejects Node classical TLS and accepts hybrid", ({
      rhdh,
    }) => {
      const namespace = rhdh.deploymentConfig.namespace;
      const host = `kafka-pq.${namespace}.svc`;
      const port = 9093;

      const classical = runNodeTlsConnectFromRhdhPod({
        namespace,
        host,
        port,
        ecdhCurve: "X25519",
        method: rhdh.deploymentConfig.method,
      });
      console.warn(
        `[Kafka-PQC-Node] classical X25519 exit=${classical.exitCode} out=${classical.stdout.trim()} err=${classical.stderr.trim()}`,
      );
      expect(
        classical.exitCode,
        `Node classical TLS to ${host}:${port} should fail (broker hybrid-only), got stdout:\n${classical.stdout}\nstderr:\n${classical.stderr}`,
      ).not.toBe(0);

      const hybrid = runNodeTlsConnectFromRhdhPod({
        namespace,
        host,
        port,
        ecdhCurve: "X25519MLKEM768",
        method: rhdh.deploymentConfig.method,
      });
      console.warn(
        `[Kafka-PQC-Node] hybrid X25519MLKEM768 exit=${hybrid.exitCode} out=${hybrid.stdout.trim()} err=${hybrid.stderr.trim()}`,
      );
      expect(
        hybrid.exitCode,
        `Node hybrid TLS to ${host}:${port} should succeed, got stdout:\n${hybrid.stdout}\nstderr:\n${hybrid.stderr}`,
      ).toBe(0);
      expect(hybrid.stdout).toMatch(/X25519MLKEM768/iu);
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
