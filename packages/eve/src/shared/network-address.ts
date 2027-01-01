import { BlockList, isIP } from "node:net";

import { z } from "zod";

export const httpServerUrlSchema = z.url({ protocol: /^https?$/ });

function addAlwaysBlockedRanges(list: BlockList): void {
  list.addSubnet("0.0.0.0", 8, "ipv4");
  list.addAddress("100.100.100.200", "ipv4");
  list.addSubnet("169.254.0.0", 16, "ipv4");
  list.addSubnet("192.0.0.0", 24, "ipv4");
  list.addSubnet("192.0.2.0", 24, "ipv4");
  list.addSubnet("192.88.99.0", 24, "ipv4");
  list.addSubnet("198.18.0.0", 15, "ipv4");
  list.addSubnet("198.51.100.0", 24, "ipv4");
  list.addSubnet("203.0.113.0", 24, "ipv4");
  list.addSubnet("224.0.0.0", 4, "ipv4");
  list.addSubnet("240.0.0.0", 4, "ipv4");
  list.addAddress("::", "ipv6");
  list.addSubnet("::", 96, "ipv6");
  list.addSubnet("::ffff:0:0:0", 96, "ipv6");
  list.addSubnet("64:ff9b::", 96, "ipv6");
  list.addSubnet("64:ff9b:1::", 48, "ipv6");
  list.addSubnet("100::", 64, "ipv6");
  list.addSubnet("2001::", 23, "ipv6");
  list.addSubnet("2001:db8::", 32, "ipv6");
  list.addSubnet("2002::", 16, "ipv6");
  list.addSubnet("fd00:ec2::", 32, "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  list.addSubnet("fec0::", 10, "ipv6");
  list.addSubnet("ff00::", 8, "ipv6");
}

const alwaysBlockedRanges = new BlockList();
addAlwaysBlockedRanges(alwaysBlockedRanges);

const reservedRanges = new BlockList();
addAlwaysBlockedRanges(reservedRanges);
reservedRanges.addSubnet("10.0.0.0", 8, "ipv4");
reservedRanges.addSubnet("100.64.0.0", 10, "ipv4");
reservedRanges.addSubnet("172.16.0.0", 12, "ipv4");
reservedRanges.addSubnet("192.168.0.0", 16, "ipv4");
reservedRanges.addSubnet("fc00::", 7, "ipv6");

const loopbackRanges = new BlockList();
loopbackRanges.addSubnet("127.0.0.0", 8, "ipv4");
loopbackRanges.addAddress("::1", "ipv6");

function normalizeAddress(host: string): string {
  const withoutBrackets = host.trim().replace(/^\[(.*)\]$/u, "$1");
  const zoneIndex = withoutBrackets.indexOf("%");
  const withoutZone = zoneIndex === -1 ? withoutBrackets : withoutBrackets.slice(0, zoneIndex);

  if (withoutZone.toLowerCase().startsWith("::ffff:")) {
    const candidate = withoutZone.slice("::ffff:".length);
    if (isIP(candidate) === 4) {
      return candidate;
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(candidate);
    if (hexMatch !== null) {
      const high = Number.parseInt(hexMatch[1]!, 16);
      const low = Number.parseInt(hexMatch[2]!, 16);
      return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
    }
  }

  return withoutZone;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeAddress(hostname).toLowerCase().replace(/\.$/u, "");

  if (normalized === "localhost" || normalized.endsWith(".localhost")) {
    return true;
  }

  const family = isIP(normalized);
  return family !== 0 && loopbackRanges.check(normalized, family === 4 ? "ipv4" : "ipv6");
}

export function isLoopbackServerUrl(urlText: string): boolean {
  const parsed = httpServerUrlSchema.safeParse(urlText);
  return parsed.success && isLoopbackHostname(new URL(parsed.data).hostname);
}

export function isAlwaysBlockedIpAddress(host: string): boolean {
  const normalized = normalizeAddress(host);

  if (isLoopbackHostname(normalized)) {
    return false;
  }

  const family = isIP(normalized);
  if (family === 0) {
    return false;
  }
  return alwaysBlockedRanges.check(normalized, family === 4 ? "ipv4" : "ipv6");
}

export function isReservedIpAddress(host: string): boolean {
  const normalized = normalizeAddress(host);

  if (isLoopbackHostname(normalized)) {
    return false;
  }

  const family = isIP(normalized);
  if (family === 0) {
    return false;
  }
  return reservedRanges.check(normalized, family === 4 ? "ipv4" : "ipv6");
}

export function isPrivateOrReservedIpAddress(host: string): boolean {
  return isLoopbackHostname(host) || isReservedIpAddress(host);
}

export function isBlockedDestinationHost(
  host: string,
  options: { readonly allowLoopback: boolean; readonly allowPrivateNetworks?: boolean },
): boolean {
  if (!options.allowLoopback && isLoopbackHostname(host)) {
    return true;
  }
  return options.allowPrivateNetworks === true
    ? isAlwaysBlockedIpAddress(host)
    : isReservedIpAddress(host);
}
