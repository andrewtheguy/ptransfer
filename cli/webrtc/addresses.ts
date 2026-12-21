import type { NetworkInterfaceInfo } from 'node:os';

/** An address of this machine a peer connection binds a UDP socket to. */
export interface LocalAddress {
  address: string;
  family: 'IPv4' | 'IPv6';
}

/**
 * The addresses to offer as host candidates, out of what
 * `os.networkInterfaces()` reports.
 *
 * Every address a peer could reach: all but loopback and link-local. An
 * IPv6 link-local address names an interface rather than a route and means
 * nothing to the other machine; an IPv4 one is what an interface gives
 * itself when nothing assigns it an address, and str0m refuses it as a
 * candidate. A machine with nothing else — offline, or a test — offers
 * loopback, so two peers on it can still find each other.
 */
export function hostAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): LocalAddress[] {
  const routable: LocalAddress[] = [];
  const loopback: LocalAddress[] = [];
  const seen = new Set<string>();
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      if (info.family !== 'IPv4' && info.family !== 'IPv6') continue;
      if (seen.has(info.address)) continue;
      seen.add(info.address);
      const entry = { address: info.address, family: info.family };
      if (info.internal) {
        loopback.push(entry);
      } else if (info.family === 'IPv6' && /^fe[89ab]/i.test(info.address)) {
        // fe80::/10
      } else if (
        info.family === 'IPv4' &&
        info.address.startsWith('169.254.')
      ) {
        // 169.254.0.0/16
      } else {
        routable.push(entry);
      }
    }
  }
  return routable.length > 0 ? routable : loopback;
}

/** `address` and `port` as one string: `1.2.3.4:5`, `[::1]:5`. */
export function socketAddress(local: LocalAddress, port: number): string {
  return local.family === 'IPv6'
    ? `[${local.address}]:${port}`
    : `${local.address}:${port}`;
}
