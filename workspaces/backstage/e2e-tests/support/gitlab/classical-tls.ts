import tls from "node:tls";

/**
 * Groups the self-hosted GitLab front end will finish a handshake with.
 * Excludes X25519MLKEM768, whose key share makes OpenSSL 3.5 (Node 24) send a
 * ClientHello that this front end disconnects before the handshake completes.
 *
 * Playwright's APIRequestContext calls Node tls.connect with no group list, so
 * it honors tls.DEFAULT_ECDH_CURVE. Node reads that when the socket is created,
 * and the value then applies to later TLS in this worker as well. Call again
 * before each GitLab connection in case another test changed it.
 */
const CLASSICAL_TLS_GROUPS = "X25519:prime256v1:secp384r1";

export function useClassicalTlsGroups(): void {
  tls.DEFAULT_ECDH_CURVE = CLASSICAL_TLS_GROUPS;
}
