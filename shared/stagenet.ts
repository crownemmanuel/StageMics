// StageNet: how StageMics, LiveStage and StageLight find each other on the show network.
// This file is identical in all three repositories (shared/stagenet.ts): change it in all three, and bump
// STAGENET_VERSION only for a change an older app would misread (new optional fields need no bump).
//
// Why a UDP broadcast beacon and not DNS-SD/Bonjour: a broadcast is flooded to every port of the VLAN by
// every switch, managed or not, with no IGMP snooping, querier or mDNS reflector to get wrong. It needs no
// library in any of the three apps (Node dgram, Rust std::net), no system service, and no port the system
// already owns (Bonjour's 5353 belongs to mDNSResponder on a Mac). Like Bonjour it stays inside one subnet;
// a computer on another subnet is reached by asking its address directly (a `who` sent to it), and the
// apps keep every manually given address in their list.
//
// Wire: one UDP datagram per message, the text STAGENET_MAGIC followed by one JSON object (UTF-8),
// at most STAGENET_MAX_BYTES. Everything else on the port is ignored.
//
//   here      an app announces itself: broadcast every STAGENET_BEAT_MS on every IPv4 network it has, and
//             sent straight back to whoever asked with `who`.
//   who       "who is there?": every app answers with `here`, to the address and port the `who` came from.
//   bye       an app is closing: forget it now instead of after STAGENET_STALE_MS.
//   ping      test the link: the app at `ctl` answers `pong` at once (to the sender's address and port).
//   outline?  ask LiveStage for its running order (scenes and groups): it answers with `outline` parts.
//   pair?     ask another app to pair for a service (StageMics ↔ Shader scene markers): its operator is asked,
//             never the app on its own; the answer is `pair`. Both go to the other app's `ctl` port.
//
// Sockets: each app binds STAGENET_PORT on 0.0.0.0 with SO_REUSEADDR (and SO_REUSEPORT where it exists), so
// several apps on one computer all hear the broadcasts, and sends from a second socket on a port of its own
// (`ctl` in its `here`). Answers and pings go to that port: a datagram sent straight to STAGENET_PORT on a
// computer with several apps reaches only one of them.
//
// Discovery is read-only: nothing in this protocol changes a show, a desk, a light or a video. What an app
// does with what it finds (connect, import, test) uses its own protocol and its own safety rules. Pairing only
// sets up a link, and only after the receiving operator says Allow. A pairing key travels once, unicast, in
// `pair?` from its owner or in the owner's `pair` after Allow: never in `here`, logs, status or exports.
//
// No imports and only erasable TypeScript: Node loads this file directly (type stripping).

export const STAGENET_PORT = 1449;
export const STAGENET_VERSION = 1;
export const STAGENET_MAGIC = "StageNet/1\n";
/** Keep every datagram under a typical MTU so nothing is fragmented. */
export const STAGENET_MAX_BYTES = 1400;
/** How often an app broadcasts `here`. */
export const STAGENET_BEAT_MS = 2000;
/** An app not heard from for this long is gone (three missed beats and a bit). */
export const STAGENET_STALE_MS = 7000;

export type StageNetApp = "stagemics" | "livestage" | "stagelight" | "shader";
export const STAGENET_APPS: Record<StageNetApp, string> = { stagemics: "StageMics", livestage: "LiveStage", stagelight: "StageLight", shader: "Shader" };

/** A link this app keeps to another app or device, for the "who talks to whom" view. */
export interface StageNetLink {
  /** What it talks to: an app id, or "dlive", "artnet", "shader"… */
  to: string;
  /** host:port it sends to. */
  target: string;
  /** Answering right now (true), not answering (false), or not known (null). */
  ok: boolean | null;
}

export interface StageNetHere {
  t: "here";
  /** Random per install, kept across restarts: tells two apps on one computer apart. */
  id: string;
  app: StageNetApp;
  /** What the operator calls it ("Show computer"); defaults to the computer's name. */
  name: string;
  /** App version ("0.2.4"). */
  version: string;
  /** The computer's name. */
  host: string;
  /** Its IPv4 addresses, show network first. */
  addrs: string[];
  /** The UDP port that answers `ping` and `outline?` (its sending socket). */
  ctl: number;
  /** Ports others use to talk to it: http, osc, remote (StageLight's other-computers port)… */
  ports: Record<string, number>;
  /** Protocol versions it speaks: stagenet, sound (StageMics OSC), api, agent… */
  protocols: Record<string, number>;
  /** The open show's name. */
  show: string | null;
  /**
   * Running the show, not just building it: StageMics connected to a real desk (not dry run), LiveStage with
   * its output window on the wall, StageLight with output armed. Others treat a show machine with care.
   */
  showMachine: boolean;
  /** Why it would refuse a whole-show change right now ("A scene is live", "Recording"), else null. */
  busy: string | null;
  /**
   * Manual takeover is on: its operator runs the show by hand and it ignores every remote show command (cues from
   * LiveStage included) until that operator turns it off. Others show it loudly. Left out when off.
   */
  takeover?: boolean;
  /** One short line for the list ("Desk connected · 192.168.1.70"). */
  status: string;
  links: StageNetLink[];
}
export interface StageNetWho { t: "who"; id: string; app: StageNetApp }
export interface StageNetBye { t: "bye"; id: string }
export interface StageNetPing { t: "ping"; id: string; n: number }
export interface StageNetPong { t: "pong"; id: string; n: number; app: StageNetApp; version: string }
export interface StageNetOutlineAsk { t: "outline?"; id: string; req: number }
export interface StageNetOutlineScene {
  id: string;
  name: string;
  /** Its group's id, when it is in one. */
  g?: string;
}
export interface StageNetOutline {
  t: "outline";
  id: string;
  req: number;
  /** 0-based part number and how many parts there are. */
  part: number;
  parts: number;
  show: string;
  /** Groups (id, name) in running order: only in part 0. */
  groups: { id: string; name: string }[];
  /** The next scenes in running order. */
  scenes: StageNetOutlineScene[];
}
/** Ask to pair for a service. The receiving app shows the request to its operator and never approves on its own. */
export interface StageNetPairAsk {
  t: "pair?";
  id: string;
  app: StageNetApp;
  name: string;
  /** The requester's number for this request. */
  req: number;
  /** What the pairing is for. */
  service: "markers";
  /** 4 random digits, shown on both screens so the operators know it is the right request. */
  code: string;
  /** Only when the key owner asks (Shader asking StageMics): its pairing key and recorder port. */
  key?: string;
  port?: number;
}
/** The answer, sent back to the requester's ctl port. */
export interface StageNetPair {
  t: "pair";
  id: string;
  req: number;
  ok: boolean;
  /** When refused ("Declined", "Not ready: turn on the StageMics connection"). */
  reason?: string;
  /** When the key owner (Shader) approves a request: its pairing key and recorder port. */
  key?: string;
  port?: number;
  /** What the approval allows: "markers", and "record" when the requester may also start recordings. */
  can?: string[];
}
export type StageNetMessage = StageNetHere | StageNetWho | StageNetBye | StageNetPing | StageNetPong | StageNetOutlineAsk | StageNetOutline | StageNetPairAsk | StageNetPair;

/** An app as another app sees it. */
export interface StageNetPeer extends StageNetHere {
  /** The address its packets come from: the one to use. */
  ip: string;
  /** When it was last heard (ms). */
  seen: number;
  /** Found by asking an address by hand, not by broadcast. */
  manual?: boolean;
}

// ---------------------------------------------------------------- encode / decode

export function encodeStageNet(m: StageNetMessage): string {
  return STAGENET_MAGIC + JSON.stringify(m);
}

const str = (v: unknown, max = 80): string => (typeof v === "string" ? v.slice(0, max) : "");
const port = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v > 0 && v < 65536 ? v : 0);
const int = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0);
const isApp = (v: unknown): v is StageNetApp => v === "stagemics" || v === "livestage" || v === "stagelight" || v === "shader";
const pairKey = (m: Record<string, unknown>) => ({ ...(typeof m.key === "string" && m.key ? { key: m.key.slice(0, 500) } : {}), ...(port(m.port) ? { port: port(m.port) } : {}) });
const numMap = (v: unknown, ok: (n: unknown) => number): Record<string, number> => {
  const out: Record<string, number> = {};
  if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 16)) if (/^[\w.-]{1,24}$/.test(k) && ok(x)) out[k] = ok(x);
  return out;
};

/** A datagram's text → a checked message, or null for anything that is not StageNet. */
export function decodeStageNet(text: string): StageNetMessage | null {
  if (typeof text !== "string" || !text.startsWith(STAGENET_MAGIC) || text.length > STAGENET_MAX_BYTES * 4) return null;
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(text.slice(STAGENET_MAGIC.length));
  } catch {
    return null;
  }
  if (!m || typeof m !== "object") return null;
  const id = str(m.id, 64);
  if (!id) return null;
  switch (m.t) {
    case "here": {
      if (!isApp(m.app)) return null;
      const links = (Array.isArray(m.links) ? m.links : []).slice(0, 12).map((l: any) => ({ to: str(l?.to, 24), target: str(l?.target, 64), ok: typeof l?.ok === "boolean" ? l.ok : null })).filter((l: StageNetLink) => l.to);
      return {
        t: "here", id, app: m.app, name: str(m.name) || str(m.host) || STAGENET_APPS[m.app], version: str(m.version, 24), host: str(m.host),
        addrs: (Array.isArray(m.addrs) ? m.addrs : []).filter((a: unknown) => typeof a === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(a)).slice(0, 8),
        ctl: port(m.ctl), ports: numMap(m.ports, port), protocols: numMap(m.protocols, int),
        show: typeof m.show === "string" ? m.show.slice(0, 80) : null, showMachine: m.showMachine === true, busy: typeof m.busy === "string" && m.busy ? m.busy.slice(0, 80) : null,
        status: str(m.status, 120), links, ...(m.takeover === true ? { takeover: true } : {}),
      };
    }
    case "who":
      return isApp(m.app) ? { t: "who", id, app: m.app } : null;
    case "bye":
      return { t: "bye", id };
    case "ping":
      return { t: "ping", id, n: int(m.n) };
    case "pong":
      return isApp(m.app) ? { t: "pong", id, n: int(m.n), app: m.app, version: str(m.version, 24) } : null;
    case "outline?":
      return { t: "outline?", id, req: int(m.req) };
    case "outline": {
      const parts = int(m.parts), part = int(m.part);
      if (parts < 1 || parts > 500 || part < 0 || part >= parts) return null;
      return {
        t: "outline", id, req: int(m.req), part, parts, show: str(m.show),
        groups: (Array.isArray(m.groups) ? m.groups : []).filter((g: any) => typeof g?.id === "string").map((g: any) => ({ id: str(g.id, 64), name: str(g.name) })),
        scenes: (Array.isArray(m.scenes) ? m.scenes : []).filter((s: any) => typeof s?.id === "string").map((s: any) => ({ id: str(s.id, 64), name: str(s.name), ...(typeof s.g === "string" && s.g ? { g: str(s.g, 64) } : {}) })),
      };
    }
    case "pair?":
      if (!isApp(m.app) || m.service !== "markers" || typeof m.code !== "string" || !/^\d{4}$/.test(m.code)) return null;
      return { t: "pair?", id, app: m.app, name: str(m.name), req: int(m.req), service: "markers", code: m.code, ...pairKey(m) };
    case "pair":
      return {
        t: "pair", id, req: int(m.req), ok: m.ok === true, ...(typeof m.reason === "string" && m.reason ? { reason: m.reason.slice(0, 120) } : {}), ...pairKey(m),
        ...(Array.isArray(m.can) ? { can: m.can.filter((c: unknown) => typeof c === "string" && /^[\w.-]{1,24}$/.test(c)).slice(0, 8) } : {}),
      };
    default:
      return null;
  }
}

// ---------------------------------------------------------------- networks

/** The broadcast address of an IPv4 network (address + netmask), or null for one that has none (/31, /32). */
export function stageNetBroadcast(address: string, netmask: string): string | null {
  const n = (s: string) => s.split(".").reduce((a, x) => a * 256 + Number(x), 0);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address) || !/^\d{1,3}(\.\d{1,3}){3}$/.test(netmask)) return null;
  const mask = n(netmask);
  if (mask >= 0xfffffffe) return null;
  const v = ((n(address) & mask) | (~mask >>> 0)) >>> 0;
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255].join(".");
}

/** Show network first: private ranges, then the rest, then VPN (100.64/10) and self-assigned (169.254) last. */
export function stageNetRank(address: string): number {
  if (address.startsWith("192.168.") || address.startsWith("10.") || /^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 0;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)) return 3;
  if (address.startsWith("169.254.")) return 4;
  return 1;
}

// ---------------------------------------------------------------- what an app has seen

/** The peers one app has heard, by id. Pure: the caller feeds it messages and the time. */
export class StageNetTable {
  peers = new Map<string, StageNetPeer>();
  self: string;
  constructor(self: string) {
    this.self = self;
  }
  /** A message arrived from `ip`. Returns true when the list changed in a way worth showing. */
  heard(m: StageNetMessage, ip: string, now: number, manual = false): boolean {
    if (m.id === this.self) return false;
    if (m.t === "bye") return this.peers.delete(m.id);
    if (m.t !== "here") {
      const p = this.peers.get(m.id);
      if (p) p.seen = now;
      return false;
    }
    const old = this.peers.get(m.id);
    const next: StageNetPeer = { ...m, ip, seen: now, ...(manual || old?.manual ? { manual: true } : {}) };
    this.peers.set(m.id, next);
    if (!old) return true;
    const { seen: _a, ...x } = old;
    const { seen: _b, ...y } = next;
    return JSON.stringify(x) !== JSON.stringify(y);
  }
  /** Forget peers not heard from in STAGENET_STALE_MS. Returns true if any went. */
  expire(now: number, staleMs = STAGENET_STALE_MS): boolean {
    let gone = false;
    for (const [k, p] of this.peers) if (now - p.seen > staleMs) gone = this.peers.delete(k) || gone;
    return gone;
  }
  /** Show machines first, then by app and name. */
  list(): StageNetPeer[] {
    return [...this.peers.values()].sort((a, b) => Number(b.showMachine) - Number(a.showMachine) || a.app.localeCompare(b.app) || a.name.localeCompare(b.name));
  }
}

// ---------------------------------------------------------------- LiveStage's running order

/** Split a running order into `outline` datagrams that each fit STAGENET_MAX_BYTES. */
export function splitOutline(id: string, req: number, show: string, groups: { id: string; name: string }[], scenes: StageNetOutlineScene[]): StageNetOutline[] {
  const fits = (o: StageNetOutline) => new TextEncoder().encode(encodeStageNet(o)).length <= STAGENET_MAX_BYTES;
  const cut = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);
  const out: StageNetOutline[] = [];
  let cur: StageNetOutline = { t: "outline", id, req, part: 0, parts: 0, show: cut(show, 80), groups: groups.map((g) => ({ id: cut(g.id, 64), name: cut(g.name, 80) })), scenes: [] };
  // Many groups: shorten their names until part 0 fits (ids must stay whole).
  for (let max = 80; !fits(cur) && max > 4; max = Math.floor(max / 2)) cur.groups = cur.groups.map((g) => ({ ...g, name: cut(g.name, max) }));
  for (const s0 of scenes) {
    const s = { id: cut(s0.id, 64), name: cut(s0.name, 80), ...(s0.g ? { g: cut(s0.g, 64) } : {}) };
    cur.scenes.push(s);
    if (!fits({ ...cur, parts: 999, part: 999 })) {
      cur.scenes.pop();
      if (cur.scenes.length || cur.part > 0 || cur.groups.length) {
        out.push(cur);
        cur = { t: "outline", id, req, part: out.length, parts: 0, show: cur.show, groups: [], scenes: [s] };
      } else cur.scenes.push(s);
    }
  }
  out.push(cur);
  for (const o of out) o.parts = out.length;
  return out;
}

/** Put `outline` parts back together: the whole running order once every part is there, else null. */
export function joinOutline(parts: StageNetOutline[]): { show: string; groups: { id: string; name: string }[]; scenes: StageNetOutlineScene[] } | null {
  if (!parts.length) return null;
  const total = parts[0].parts;
  const byPart = new Map(parts.map((p) => [p.part, p]));
  if (byPart.size !== total) return null;
  const all = [...byPart.values()].sort((a, b) => a.part - b.part);
  return { show: all[0].show, groups: all[0].groups, scenes: all.flatMap((p) => p.scenes) };
}
