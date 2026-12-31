import { OpenLDAPHelper } from "@red-hat-developer-hub/e2e-test-utils/openldap";
import {
  type OpensslSClientResult,
  resolvedKeyExchangeGroup,
  runOpensslSClientFromRhdhPod,
  TLS_GROUPS,
  type TlsGroup,
} from "@red-hat-developer-hub/e2e-test-utils/pqc";
import type { DeploymentMethod } from "@red-hat-developer-hub/e2e-test-utils/rhdh";
import { expect, test } from "@red-hat-developer-hub/e2e-test-utils/test";

const CONFIG_DIR = "tests/config/openldap-pqc";

/**
 * OpenLDAP LDAPS PQC checks (RHIDP-17887), same shape as openssl-pqc-https.
 *
 * Deploys quay.io/rhdh-test/security:openldap-ubi10.2 with LDAPS (port 1636)
 * via OpenLDAPHelper({ enableTls: true }), then runs openssl s_client inside
 * the RHDH hub container against the in-cluster Service DNS (east-west).
 */
test.describe("OpenLDAP PQC LDAPS", () => {
  let openldap: OpenLDAPHelper;
  let namespace: string;
  let method: DeploymentMethod;

  test.beforeAll(async ({ rhdh }, testInfo) => {
    test.setTimeout(600_000);
    namespace = rhdh.deploymentConfig.namespace;
    method = rhdh.deploymentConfig.method;
    testInfo.annotations.push({
      type: "component",
      description: "openldap-pqc",
    });

    openldap = new OpenLDAPHelper({ enableTls: true });

    await test.runOnce(`openldap-pqc-https-setup-${namespace}`, async () => {
      await rhdh.configure({
        auth: "guest",
        dynamicPlugins: `${CONFIG_DIR}/dynamic-plugins.yaml`,
      });
      await rhdh.deploy();
      await openldap.deploy(namespace);
    });

    // Survive worker restart when runOnce skips deploy.
    openldap.deploymentConfig.namespace = namespace;
  });

  test("RHDH container can establish hybrid KEM LDAPS", async () => {
    test.setTimeout(120_000);
    const group = TLS_GROUPS.hybrid;
    const { tlsInfo, negotiated } = handshake(group);

    expect(
      tlsInfo.hasHandshakeError,
      `handshake failed for group ${group}:\n${tlsInfo.raw}`,
    ).toBe(false);
    expect(tlsInfo.protocol).toMatch(/TLSv1\.3/iu);
    expect(negotiated?.toLowerCase()).toBe(group.toLowerCase());
  });

  test("RHDH container can fall back to classical LDAPS against a PQ-capable peer", async () => {
    test.setTimeout(120_000);
    const group = TLS_GROUPS.classical;
    const { tlsInfo, negotiated } = handshake(group);

    expect(
      tlsInfo.hasHandshakeError,
      `classical fallback handshake failed:\n${tlsInfo.raw}`,
    ).toBe(false);
    expect(tlsInfo.protocol).toMatch(/TLSv1\.3/iu);
    // Classical OpenSSL output often uses "Peer Temp Key: X25519" instead of
    // "Negotiated TLS1.3 group".
    expect(negotiated?.toLowerCase()).toBe(group.toLowerCase());
  });

  function handshake(group: TlsGroup): {
    tlsInfo: OpensslSClientResult;
    negotiated: string | undefined;
  } {
    const host = openldap.getServiceHost();
    const port = openldap.getLdapsPort();
    const tlsInfo = runOpensslSClientFromRhdhPod({
      namespace,
      host,
      port,
      group,
      method,
    });
    const negotiated = resolvedKeyExchangeGroup(tlsInfo);

    console.info(`[PQC] target=ldaps://${host}:${port} group=${group}`);
    console.info(`[PQC] Protocol: ${tlsInfo.protocol ?? "unknown"}`);
    console.info(`[PQC] Negotiated key exchange: ${negotiated ?? "unknown"}`);
    console.info(
      `[PQC] Verify return code: ${tlsInfo.verifyReturnCode ?? "unknown"}`,
    );

    return { tlsInfo, negotiated };
  }
});
