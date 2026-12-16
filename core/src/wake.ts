/**
 * Wake-on-LAN details for this PC, sent to paired phones in the welcome (WelcomeMsg.wake) so a phone on the same
 * network can send a magic packet when the PC is asleep. Only the wired/Wi-Fi LAN adapters: no Tailscale (a sleeping
 * PC's Tailscale is down too), no virtual switches, no loopback.
 */
import os from "node:os";
import type { WakeTarget } from "@jarvis/protocol";

type Interfaces = ReturnType<typeof os.networkInterfaces>;

const VIRTUAL = /vethernet|wsl|hyper-v|virtualbox|vmware|docker|tailscale|zerotier|loopback/i;

function isPrivateLan(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** The subnet's broadcast address (address | ~netmask), or null for a malformed pair. */
export function broadcastOf(address: string, netmask: string): string | null {
  const a = address.split(".").map(Number);
  const m = netmask.split(".").map(Number);
  if (a.length !== 4 || m.length !== 4 || [...a, ...m].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return a.map((o, i) => (o | (~m[i] & 255)) & 255).join(".");
}

export function wakeTargets(ifaces: Interfaces = os.networkInterfaces()): WakeTarget[] {
  const out: WakeTarget[] = [];
  const seen = new Set<string>();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal || !isPrivateLan(a.address)) continue;
      const mac = a.mac?.toLowerCase();
      if (!mac || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) || mac === "00:00:00:00:00:00") continue;
      const broadcast = broadcastOf(a.address, a.netmask);
      if (!broadcast || seen.has(mac + broadcast)) continue;
      seen.add(mac + broadcast);
      out.push({ mac, address: a.address, broadcast });
    }
  }
  return out.slice(0, 4);
}
