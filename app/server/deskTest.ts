// "Test connection" on Settings → Desk & mics: can this computer reach the desk at host:port at all?
// Opens a plain TCP connection, closes it the moment it is up and sends NO bytes, so the desk hears
// nothing (it works in dry run, and next to a live link). Also lists this computer's IPv4 addresses
// and whether one is in the same range as the desk, the usual reason a dLive does not answer.

import { isIPv4, Socket } from "node:net";
import { networkInterfaces } from "node:os";

export interface DeskTestResult {
  host: string;
  port: number;
  reachable: boolean;
  /** Time to open the connection. */
  ms: number | null;
  /** refused | timeout | no-route | bad-address | error */
  reason: string | null;
  message: string;
  /** This computer's IPv4 addresses; sameRange = same subnet as the desk (by this address's mask). */
  addresses: { address: string; netmask: string; name: string; sameRange: boolean | null }[];
  /** null when the desk's address is a name or this computer (127.x). */
  sameRange: boolean | null;
}

const ip4 = (a: string) => a.split(".").reduce((n, x) => (n << 8) + Number(x), 0) >>> 0;

export function localAddresses(host: string): DeskTestResult["addresses"] {
  const out: DeskTestResult["addresses"] = [];
  // A name, or this computer itself (the pretend desk): "same range" means nothing there.
  const ranged = isIPv4(host) && !host.startsWith("127.");
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family !== "IPv4" || i.internal) continue;
      const mask = ip4(i.netmask);
      out.push({ address: i.address, netmask: i.netmask, name, sameRange: ranged ? (ip4(i.address) & mask) === (ip4(host) & mask) : null });
    }
  }
  return out;
}

export function testDesk(host: string, port: number, timeoutMs = 2000): Promise<DeskTestResult> {
  const addresses = localAddresses(host);
  const sameRange = addresses.some((a) => a.sameRange === null) ? null : addresses.some((a) => a.sameRange);
  const where = `${host}:${port}`;
  const done = (reachable: boolean, ms: number | null, reason: string | null, message: string): DeskTestResult => ({ host, port, reachable, ms, reason, message, addresses, sameRange });
  return new Promise((resolve) => {
    const t0 = performance.now();
    const sock = new Socket();
    let settled = false;
    const finish = (r: DeskTestResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners("connect");
      sock.on("error", () => {});
      sock.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish(done(false, null, "timeout", `Nothing answered at ${where} within ${timeoutMs / 1000} s`)), timeoutMs);
    sock.once("connect", () => {
      const ms = Math.round(performance.now() - t0);
      finish(done(true, ms, null, `Something is answering at ${where} (${ms} ms)`));
    });
    sock.once("error", (e: NodeJS.ErrnoException) => {
      const code = e.code ?? "";
      if (code === "ECONNREFUSED") finish(done(false, null, "refused", `${host} answered, but nothing is listening on port ${port} (is MIDI over TCP on?)`));
      else if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EHOSTDOWN" || code === "EADDRNOTAVAIL") finish(done(false, null, "no-route", `No route to ${host}: this computer is not on the desk's network`));
      else if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ERR_INVALID_IP_ADDRESS") finish(done(false, null, "bad-address", `“${host}” is not an address this computer can find`));
      else finish(done(false, null, "error", `${where}: ${e.message}`));
    });
    try {
      sock.connect({ host, port });
    } catch (e) {
      finish(done(false, null, "bad-address", `“${host}”: ${e instanceof Error ? e.message : String(e)}`));
    }
  });
}
