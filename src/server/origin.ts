import type { FastifyRequest } from "fastify";

/** URL の hostname の形で比べる（IPv6 は角括弧つき）。 */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function isLoopbackOrigin(origin: string): boolean {
  if (!/^https?:\/\//i.test(origin)) return false;
  const hostname = hostnameOf(origin);
  return hostname !== null && LOOPBACK_HOSTNAMES.has(hostname);
}

/** DNS リバインディングでは Origin が付かないことがあり、Host だけが外部のドメイン名のまま残る。 */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const hostname = hostnameOf(`http://${host}`);
  return hostname !== null && LOOPBACK_HOSTNAMES.has(hostname);
}

export function hasForeignOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return false;
  return !isLoopbackOrigin(origin);
}
