// Runs `openssl s_client` inside the RHDH pod to inspect the TLS 1.3 handshake
// with the Kafka broker. Local copy of the helper landing in
// @red-hat-developer-hub/e2e-test-utils/pqc (PR #205): 2.2.9 has no ./pqc
// export, so the swap later is only an import change.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import { type DeploymentMethod } from "@red-hat-developer-hub/e2e-test-utils/rhdh";

import { type TlsGroup } from "./constants.js";

export type OpensslSClientResult = {
  raw: string;
  protocol: string | undefined;
  negotiatedGroup: string | undefined;
  peerTempKey: string | undefined;
  verifyReturnCode: string | undefined;
  hasHandshakeError: boolean;
};

/** Prefer OC_PATH, then fixed absolute paths — avoid PATH-based resolution. */
function ocBin(): string {
  const candidates = [
    process.env.OC_PATH,
    "/usr/local/bin/oc",
    "/usr/bin/oc",
  ].filter((p): p is string => Boolean(p));
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      "oc not found at /usr/bin/oc or /usr/local/bin/oc; set OC_PATH",
    );
  }
  return found;
}

/** Hub only — not postgresql, which also carries instance=redhat-developer-hub. */
const HUB_POD_SELECTORS: Record<DeploymentMethod, string> = {
  helm: "app.kubernetes.io/name=developer-hub",
  operator: "rhdh.redhat.com/app=backstage-developer-hub",
};

/**
 * Resolve the hub pod. `method` is the effective install method from
 * `RHDHDeployment.deploymentConfig.method`, which wins over INSTALLATION_METHOD.
 * When neither is known, both selectors are tried so an operator install is not
 * silently searched with the Helm-only label.
 */
export function getRhdhPodName(
  namespace: string,
  method?: DeploymentMethod,
): string {
  const selectors = method
    ? [HUB_POD_SELECTORS[method]]
    : [HUB_POD_SELECTORS.helm, HUB_POD_SELECTORS.operator];

  for (const labelSelector of selectors) {
    // `{.items[*]}` instead of `{.items[0]}`: when the selector matches nothing,
    // oc prints nothing and exits 0, so the loop can try the next selector.
    // Indexing the empty list makes oc exit 1 and the lookup throws before the
    // operator selector is reached. A genuine oc failure still throws here, so
    // the real cause is not reported as "no hub pod found".
    const [podName] = execFileSync(
      ocBin(),
      [
        "get",
        "pod",
        "-n",
        namespace,
        "-l",
        labelSelector,
        "-o",
        "jsonpath={.items[*].metadata.name}",
      ],
      { encoding: "utf-8" },
    )
      .split(/\s+/)
      .filter(Boolean);
    if (podName) {
      return podName;
    }
  }

  throw new Error(
    `No RHDH hub pod found in ${namespace} (tried selectors: ${selectors.join(", ")})`,
  );
}

/**
 * Value after a fixed `label:` line. Prefix matching keeps the scan linear:
 * the label is known, so there is nothing to backtrack over.
 */
function firstLabelValue(raw: string, label: string): string | undefined {
  const needle = label.toLowerCase();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.toLowerCase().startsWith(needle)) {
      continue;
    }
    const value = trimmed.slice(label.length).trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}

/** Anything s_client actually printed, so it can be told apart from oc/exec noise. */
const OPENSSL_OUTPUT_MARKER =
  /CONNECTED|s_client|Protocol:|Certificate chain|SSL routines|handshake/iu;

export function parseOpensslSClientOutput(raw: string): OpensslSClientResult {
  const protocol = firstLabelValue(raw, "Protocol:");
  const negotiatedGroup = firstLabelValue(raw, "Negotiated TLS1.3 group:");
  // "Peer Temp Key: X25519, 253 bits" — only the algorithm name is useful.
  const peerTempKey = firstLabelValue(raw, "Peer Temp Key:")?.split(",")[0];
  const verifyReturnCode = firstLabelValue(raw, "Verify return code:");

  // A completed handshake always reports a protocol; without it nothing connected.
  const hasHandshakeError =
    /ssl(v3)?\s+alert/iu.test(raw) ||
    /handshake failure/iu.test(raw) ||
    /no suitable (key share|signature algorithm|shared cipher)/iu.test(raw) ||
    /:error:[0-9A-F]+:SSL routines:/iu.test(raw) ||
    !protocol;

  return {
    raw,
    protocol,
    negotiatedGroup,
    peerTempKey,
    verifyReturnCode,
    hasHandshakeError,
  };
}

/** Resolve the negotiated key-exchange name across classical and PQ output forms. */
export function resolvedKeyExchangeGroup(
  result: OpensslSClientResult,
): string | undefined {
  return result.negotiatedGroup ?? result.peerTempKey;
}

/**
 * Run openssl s_client inside the RHDH hub container against the given in-cluster
 * Service (east-west TLS terminated by the peer's OpenSSL, not by a Route).
 *
 * Only genuine s_client output is parsed. A failure to reach the pod, run the
 * command, or start openssl throws instead of returning a clean-looking result,
 * so a caller checking `!hasHandshakeError` cannot record a handshake that never
 * happened.
 */
export function runOpensslSClientFromRhdhPod(options: {
  namespace: string;
  host: string;
  port: number;
  group: TlsGroup;
  /** Effective install method, e.g. `rhdh.deploymentConfig.method`. */
  method?: DeploymentMethod;
}): OpensslSClientResult {
  const { namespace, host, group, port, method } = options;

  let raw: string;
  try {
    const podName = getRhdhPodName(namespace, method);
    // openssl is started directly, without a shell in the container, so the
    // connection target cannot be reinterpreted as shell syntax. Empty stdin
    // makes s_client stop once the handshake is printed.
    raw = execFileSync(
      ocBin(),
      [
        "exec",
        "-n",
        namespace,
        podName,
        "--",
        "openssl",
        "s_client",
        "-connect",
        `${host}:${port}`,
        "-servername",
        host,
        "-groups",
        group,
      ],
      { encoding: "utf-8", input: "" },
    );
  } catch (error) {
    // openssl can exit non-zero while still printing real handshake output:
    // that is a handshake failure, not an infrastructure failure.
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const stdout = (err.stdout ?? "").trim();
    if (OPENSSL_OUTPUT_MARKER.test(stdout)) {
      return parseOpensslSClientOutput(stdout);
    }

    const detail = (err.stderr ?? "").trim() || err.message || String(error);
    throw new Error(
      `Could not run openssl s_client from the RHDH pod in ${namespace} against ${host}:${port} — ${detail}`,
      { cause: error },
    );
  }

  return parseOpensslSClientOutput(raw);
}
