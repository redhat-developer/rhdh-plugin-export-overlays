import { setDefaultResultOrder } from "node:dns";

// CI runners often have a broken IPv6 route to GitLab. Node 24's default
// `verbatim` order tries that address first, and the handshake is reset
// before the HTTP request is sent.
setDefaultResultOrder("ipv4first");

const MAX_ATTEMPTS = 3;

function isTransientGitLabConnectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes(
      "disconnected before secure TLS connection was established",
    ) ||
    message.includes("socket hang up") ||
    message.includes("ECONNRESET")
  );
}

/**
 * Retry a GitLab call whose connection died before the request was sent.
 * HTTP error responses are not retried.
 */
export async function withGitLabConnectRetry<T>(
  operation: () => Promise<T>,
  resetConnection: () => Promise<void>,
  description: string,
): Promise<T> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt === MAX_ATTEMPTS || !isTransientGitLabConnectError(error)) {
        throw error;
      }
      console.warn(
        `GitLab ${description} dropped before TLS was established (attempt ${attempt}/${MAX_ATTEMPTS}); opening a new connection`,
      );
      await resetConnection();
      await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
    }
  }
  throw new Error(`GitLab ${description} failed without a captured error`);
}
