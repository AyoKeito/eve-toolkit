import { isIPv4, isIPv6 } from "node:net";
import type { FastifyRequest } from "fastify";

/**
 * The key the API rate limit (cors.ts) and the live-compute budget (client-budget.ts) count a
 * client under: an IPv4 address as it is, an IPv6 address by its /64 prefix.
 *
 * An IPv6 subscriber is normally given a whole /64 (SLAAC, privacy addresses) and can send from
 * any address in it, so keying the full address would hand one client 2^64 fresh budgets. A
 * household behind one /64 shares a budget, as a household behind one IPv4 NAT address does.
 * An IPv4 address written as IPv6 (::ffff:203.0.113.10, what a dual-stack socket reports for an
 * IPv4 peer) is keyed as the IPv4 address: its /64 is ::, shared by every IPv4 client.
 *
 * Anything that is not an IP address is returned unchanged, so it still gets a budget of its
 * own; request.ip is always an address (the socket's, or the X-Forwarded-For entry nginx writes).
 */
export function clientKey(ip: string): string {
  if (isIPv4(ip)) return ip;
  const address = ip.split("%")[0]!; // a link-local zone (fe80::1%eth0) is not part of the address
  if (!isIPv6(address)) return ip;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6]! >> 8, groups[6]! & 0xff, groups[7]! >> 8, groups[7]! & 0xff].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

/** clientKey of the request's client address (request.ip; see TRUST_PROXY in docs/PORTAINER.md). */
export function requestClientKey(request: FastifyRequest): string {
  return clientKey(request.ip);
}

/** The eight 16-bit groups of a valid IPv6 address (net.isIPv6), "::" and a dotted IPv4 tail expanded. */
function ipv6Groups(address: string): number[] {
  const parse = (part: string): number[] =>
    part === ""
      ? []
      : part.split(":").flatMap((piece) => {
          if (!piece.includes(".")) return [Number.parseInt(piece, 16)];
          const [a, b, c, d] = piece.split(".").map(Number) as [number, number, number, number];
          return [(a << 8) | b, (c << 8) | d];
        });
  const gap = address.indexOf("::");
  if (gap === -1) return parse(address);
  const head = parse(address.slice(0, gap));
  const tail = parse(address.slice(gap + 2));
  return [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
}
