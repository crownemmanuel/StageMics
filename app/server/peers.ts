// The show network in StageMics: the commands behind Settings → Show network (who is out there, test a link)
// and moving a show from one StageMics to another without a file to carry.
//
// Moving a show. The rule is one click on each side:
//  · a show leaves a computer only when someone at that computer says so (Send my show, or Yes to a request);
//  · a show replaces another only when someone at the receiving computer says Yes, after seeing what is in it.
// Send: this StageMics posts its show file to the other one's /api/peer/offer. That only puts a question on
// the other operator screen ("Build Mac wants to send you “Salvation”: 24 scenes…"); nothing is imported until
// someone there answers Import, and then it goes through show.import like a file would (backup kept, refused
// while a scene is live or recording, the desk never touched, the receiver keeps its own desk address).
// Get: this StageMics asks the other one (/api/peer/request); its operator is asked whether to send, and on Yes
// it sends as above, so the show still asks here before it replaces anything.
// The LAN endpoints answer private / same-network addresses only, take one waiting question at a time, never
// a web page (Origin), and never export or import by themselves: the operator screen and API stay this-computer
// only as before. The sender learns the outcome by asking /api/peer/offer/<id> (an id only it knows).

import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { STAGENET_APPS, type StageNetPeer } from "../../shared/stagenet.ts";
import { UserError } from "./errors.ts";
import type { Engine } from "./engine.ts";
import { fromNetwork } from "./importer.ts";
import { buildShowFile, parseShowFile, summarize } from "./showfile.ts";
import { ShaderPairs, type ShaderPairAsk, type ShaderPairing } from "./shaderPair.ts";
import type { StageNetNode, StageNetStatus } from "./stagenet.ts";

type Args = Record<string, unknown>;
export type ShowSummary = ReturnType<typeof summarize>;

export interface PeerFrom {
  id: string;
  name: string;
  host: string;
  ip: string;
  version: string;
}
/** A question waiting on this operator screen. */
export interface PeerAsk {
  id: string;
  /** offer: another StageMics wants to send its show here; request: another StageMics wants this show. */
  kind: "offer" | "request";
  from: PeerFrom;
  at: number;
  expires: number;
  summary?: ShowSummary;
  /** An offer that answers a request this computer made (Get its show). */
  requested?: boolean;
  /** A request: the asking StageMics' web port, where the show is sent on Yes. */
  httpPort?: number;
}
export interface Transfer {
  id: string;
  dir: "send" | "get";
  peer: { name: string; ip: string };
  state: "asking" | "waiting" | "sent" | "accepted" | "declined" | "failed" | "expired";
  message: string;
  at: number;
}
export interface NetworkRuntime extends StageNetStatus {
  asks: PeerAsk[];
  transfers: Transfer[];
  /** Shaders asking to receive scene markers, waiting for the operator (never the key). */
  shaderAsks: ShaderPairAsk[];
  /** This StageMics' Request connection to a Shader, and how it went. */
  shaderPairing: ShaderPairing | null;
}

/** How long a question waits for an answer. */
const ASK_MS = 3 * 60_000;
const POLL_MS = 1500;
const FILE_LIMIT = 64_000_000;

const v4 = (s: string) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s.replace(/^::ffff:/i, ""));
  return m ? m.slice(1).reduce((a, x) => a * 256 + Number(x), 0) : null;
};
const inNet = (a: number, base: string, bits: number) => {
  const b = v4(base)!;
  const mask = bits ? (0xffffffff << (32 - bits)) >>> 0 : 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
};
/** A private address, loopback, or one on a network of this computer: never the internet. */
export function onShowNetwork(addr: string | undefined): boolean {
  if (!addr) return false;
  if (addr === "::1") return true;
  const a = v4(addr);
  if (a === null) return false;
  if ([["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16], ["100.64.0.0", 10], ["127.0.0.0", 8]].some(([b, n]) => inNet(a, b as string, n as number))) return true;
  for (const list of Object.values(networkInterfaces()))
    for (const i of list ?? []) {
      if (i.family !== "IPv4") continue;
      const mask = v4(i.netmask);
      const bits = mask === null ? 32 : mask.toString(2).replace(/0/g, "").length;
      if (inNet(a, i.address, bits)) return true;
    }
  return false;
}

const newId = () => randomBytes(12).toString("hex");
const s = (a: Args, k: string) => {
  const v = a[k];
  if (typeof v !== "string" || !v.trim()) throw new UserError(`${k} is required`);
  return v.trim();
};

async function postJson(url: string, body: unknown, timeoutMs = 15000) {
  let r: Response;
  try {
    r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new UserError(`${url.replace(/\/api.*/, "")} did not answer (${e instanceof Error ? (e.cause as Error)?.message ?? e.message : e})`);
  }
  const j = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; [k: string]: unknown } | null;
  if (!r.ok || !j?.ok) throw new UserError(j?.error ?? `HTTP ${r.status}`);
  return j;
}

export class ShowNetwork {
  rt: NetworkRuntime;
  shader: ShaderPairs;
  private files = new Map<string, string>();
  /** What became of offers and requests made to this computer, for the asking side (kept 10 minutes). */
  private outcomes = new Map<string, { state: Transfer["state"]; message: string; at: number }>();
  /** Requests this computer made: the answering offer is marked as asked for. */
  private myRequests = new Set<string>();
  private lastOffer = new Map<string, number>();
  private timer: ReturnType<typeof setInterval>;
  private engine: Engine;
  private node: StageNetNode;
  private httpPort: number;
  private log: (m: string) => void;
  private changed: () => void;

  constructor(o: { engine: Engine; node: StageNetNode; httpPort: number; log: (m: string) => void; changed: () => void }) {
    this.engine = o.engine;
    this.node = o.node;
    this.httpPort = o.httpPort;
    this.log = o.log;
    this.changed = o.changed;
    this.rt = { ...o.node.st, asks: [], transfers: [], shaderAsks: [], shaderPairing: null };
    this.shader = new ShaderPairs({
      engine: o.engine,
      node: o.node,
      log: o.log,
      changed: () => {
        this.rt.shaderAsks = this.shader.asks;
        this.rt.shaderPairing = this.shader.pairing ? { ...this.shader.pairing } : null;
        this.changed();
      },
    });
    this.timer = setInterval(() => this.expire(), 5000);
    this.timer.unref();
  }

  /** The node's status changed: copy it into the runtime the screens see. */
  sync() {
    Object.assign(this.rt, this.node.st);
    this.shader.follow(this.node.st.peers);
    this.changed();
  }

  close() {
    clearInterval(this.timer);
    this.shader.close();
  }

  /** Why this StageMics would refuse to replace its show right now. */
  busy(): string | null {
    if (this.engine.rec.recording) return "Recording";
    if (this.engine.activeScene()) return "A scene is live";
    return null;
  }

  private from(): Omit<PeerFrom, "ip"> & { app: "stagemics" } {
    const h = this.node.here();
    return { id: h.id, name: h.name, host: h.host, version: h.version, app: "stagemics" };
  }

  private expire() {
    const now = Date.now();
    let changed = false;
    for (const a of [...this.rt.asks]) {
      if (a.expires > now) continue;
      this.rt.asks = this.rt.asks.filter((x) => x !== a);
      this.files.delete(a.id);
      this.outcomes.set(a.id, { state: "expired", message: "Nobody answered in time", at: now });
      changed = true;
    }
    for (const [k, o] of this.outcomes) if (now - o.at > 10 * 60_000) this.outcomes.delete(k);
    if (this.rt.transfers.length > 8) {
      this.rt.transfers = this.rt.transfers.slice(-8);
      changed = true;
    }
    if (changed) this.changed();
  }

  private peerOf(a: Args, app?: StageNetPeer["app"]): StageNetPeer {
    const key = s(a, "peer");
    const p = this.node.peer(key);
    if (!p) throw new UserError(`No app called “${key}” on the show network right now (Settings → Show network lists them)`);
    if (app && p.app !== app) throw new UserError(`${p.name} is ${STAGENET_APPS[p.app]}, not ${STAGENET_APPS[app]}`);
    return p;
  }

  private transfer(t: Transfer, patch: Partial<Transfer>) {
    Object.assign(t, patch, { at: Date.now() });
    this.changed();
  }

  // ---------------------------------------------------------------- commands (Engine.run)

  async run(cmd: string, a: Args): Promise<unknown> {
    switch (cmd) {
      case "network.peers":
        return { ...this.node.st, self: this.node.here(), asks: this.rt.asks, transfers: this.rt.transfers, shaderAsks: this.rt.shaderAsks, shaderPairing: this.rt.shaderPairing };
      case "network.test":
        return this.test(this.peerOf(a));
      case "network.add":
        try {
          this.node.addManual(s(a, "address"));
        } catch (e) {
          throw new UserError(e instanceof Error ? e.message : String(e));
        }
        this.sync();
        return { ok: true, manual: this.node.st.manual };
      case "network.forget":
        this.node.forgetManual(s(a, "address"));
        this.sync();
        return { ok: true, manual: this.node.st.manual };
      case "network.name":
        this.node.setName(typeof a.name === "string" ? a.name : "");
        this.sync();
        return { name: this.node.name };
      case "peer.sendShow": {
        const p = this.peerOf(a, "stagemics");
        if (!p.ports.http) throw new UserError(`${p.name} did not say which port its StageMics answers on`);
        return this.send(p.name, p.ip, p.ports.http);
      }
      case "peer.getShow":
        return this.get(this.peerOf(a, "stagemics"));
      case "peer.answer":
        return this.answer(s(a, "id"), a.accept === true);
      case "shader.pair":
        return this.shader.request(a);
      case "shader.answer":
        return this.shader.answer(s(a, "id"), a.allow === true);
      default:
        throw new UserError(`Unknown command "${cmd}"`);
    }
  }

  /** Test the link, read-only: StageNet ping, plus the app's own hello where it has one. */
  async test(p: StageNetPeer) {
    const ping = await this.node.ping(p);
    const out: Record<string, unknown> = { peer: { id: p.id, name: p.name, app: p.app, ip: p.ip, version: p.version }, ping };
    if (p.app === "stagemics" && p.ports.http) {
      const t0 = performance.now();
      try {
        const r = await fetch(`http://${p.ip}:${p.ports.http}/api/ping`, { signal: AbortSignal.timeout(2500) });
        const j = (await r.json()) as { app?: string; version?: string };
        out.http = { ok: r.ok && j.app === "stagemics", ms: Math.round(performance.now() - t0), version: j.version ?? null };
      } catch (e) {
        out.http = { ok: false, error: `Its web port ${p.ports.http} did not answer (${e instanceof Error ? e.message : e}): a firewall on that computer?` };
      }
    }
    if (p.app === "livestage") {
      try {
        const o = await this.node.outline(p);
        out.outline = { ok: true, show: o.show, scenes: o.scenes.length, groups: o.groups.length };
      } catch (e) {
        out.outline = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    const parts = [ping.ok ? `answers in ${ping.ms} ms` : ping.error];
    if (out.http) parts.push((out.http as { ok: boolean }).ok ? "its StageMics web port answers" : String((out.http as { error?: string }).error ?? "its web port answers something else"));
    if (out.outline) parts.push((out.outline as { ok: boolean }).ok ? `running order: ${(out.outline as { scenes: number }).scenes} scenes` : String((out.outline as { error: string }).error));
    out.ok = ping.ok && (out.http as { ok?: boolean } | undefined)?.ok !== false && (out.outline as { ok?: boolean } | undefined)?.ok !== false;
    out.message = `${p.name}: ${parts.join(" · ")}`;
    return out;
  }

  /** Send this show to a StageMics (a discovered peer, or the requester of a Get). */
  private async send(name: string, ip: string, port: number, requestId?: string) {
    const t: Transfer = { id: newId(), dir: "send", peer: { name, ip }, state: "asking", message: `Sending the show to ${name}…`, at: Date.now() };
    this.rt.transfers.push(t);
    this.changed();
    const file = JSON.stringify(buildShowFile(this.engine.show, this.engine.settings, this.engine.rt.appVersion));
    try {
      await postJson(`http://${ip}:${port}/api/peer/offer`, { from: this.from(), offerId: t.id, requestId: requestId ?? null, file }, 60_000);
    } catch (e) {
      this.transfer(t, { state: "failed", message: `${name}: ${e instanceof Error ? e.message : e}` });
      throw e;
    }
    this.transfer(t, { state: "waiting", message: `Waiting for someone at ${name} to answer Import` });
    this.log(`show “${this.engine.show.name}” offered to ${name} (${ip})`);
    void this.follow(t, `http://${ip}:${port}/api/peer/offer/${t.id}`, { accepted: `${name} opened the show`, declined: `${name} said no`, failed: `${name} could not open it`, expired: `Nobody at ${name} answered` });
    return { id: t.id, state: t.state, message: t.message };
  }

  /** Ask a StageMics for its show: its operator is asked; on Yes it arrives here as an offer. */
  private async get(p: StageNetPeer) {
    if (!p.ports.http) throw new UserError(`${p.name} did not say which port its StageMics answers on`);
    const busy = this.busy();
    if (busy) throw new UserError(`${busy} here: a show cannot be opened now`);
    const t: Transfer = { id: newId(), dir: "get", peer: { name: p.name, ip: p.ip }, state: "asking", message: `Asking ${p.name} for its show…`, at: Date.now() };
    this.rt.transfers.push(t);
    this.myRequests.add(t.id);
    this.changed();
    try {
      await postJson(`http://${p.ip}:${p.ports.http}/api/peer/request`, { from: this.from(), requestId: t.id, httpPort: this.httpPort });
    } catch (e) {
      this.transfer(t, { state: "failed", message: `${p.name}: ${e instanceof Error ? e.message : e}` });
      throw e;
    }
    this.transfer(t, { state: "waiting", message: `Waiting for someone at ${p.name} to say Send` });
    void this.follow(t, `http://${p.ip}:${p.ports.http}/api/peer/request/${t.id}`, { sent: `${p.name} sent its show: answer below`, declined: `${p.name} said no`, failed: `${p.name} could not send it`, expired: `Nobody at ${p.name} answered` });
    return { id: t.id, state: t.state, message: t.message };
  }

  /** Ask the other side what became of a transfer until it is settled. */
  private async follow(t: Transfer, url: string, says: Partial<Record<Transfer["state"], string>>) {
    const until = Date.now() + ASK_MS + 30_000;
    let misses = 0;
    while (Date.now() < until && (t.state === "waiting" || t.state === "asking")) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
        const j = (await r.json()) as { state?: Transfer["state"]; message?: string };
        misses = 0;
        if (j.state && j.state !== "waiting") {
          const st = j.state;
          this.transfer(t, { state: st, message: [says[st] ?? st, j.message].filter(Boolean).join(": ") });
          this.log(`show ${t.dir === "send" ? "sent to" : "asked of"} ${t.peer.name}: ${t.message}`);
        }
      } catch {
        if (++misses >= 10) this.transfer(t, { state: "failed", message: `Lost touch with ${t.peer.name}` });
      }
    }
    if (t.state === "waiting" || t.state === "asking") this.transfer(t, { state: "expired", message: says.expired ?? "No answer" });
  }

  /** The operator answered a question. */
  async answer(id: string, accept: boolean) {
    const ask = this.rt.asks.find((x) => x.id === id);
    if (!ask) throw new UserError("That question is no longer waiting (it was answered, or it expired)");
    const settle = (state: Transfer["state"], message: string) => {
      this.rt.asks = this.rt.asks.filter((x) => x !== ask);
      this.files.delete(id);
      this.outcomes.set(id, { state, message, at: Date.now() });
      this.changed();
    };
    if (!accept) {
      settle("declined", "");
      this.log(`${ask.kind === "offer" ? "declined the show offered by" : "did not send the show to"} ${ask.from.name}`);
      return { ok: true, declined: true };
    }
    if (ask.kind === "offer") {
      const json = this.files.get(id);
      if (!json) throw new UserError("That show is no longer here");
      try {
        const r = await this.engine.run("show.import", { json }, "ui");
        settle("accepted", "");
        this.log(`opened the show sent by ${ask.from.name} (${ask.from.ip})`);
        return r;
      } catch (e) {
        // Live or recording: say so to both, and keep nothing.
        settle("failed", e instanceof Error ? e.message : String(e));
        throw e;
      }
    }
    // A request: send this show to whoever asked.
    const port = Number(ask.httpPort);
    try {
      await this.send(ask.from.name, ask.from.ip, port, ask.id);
      settle("sent", "");
      return { ok: true, sent: true };
    } catch (e) {
      settle("failed", e instanceof Error ? e.message : String(e));
      throw e;
    }
  }

  // ---------------------------------------------------------------- the LAN side (http.ts)

  /** POST /api/peer/offer: another StageMics wants to send its show here. Only asks the operator. */
  offered(ip: string, body: unknown): { offerId: string } {
    const b = (body ?? {}) as { from?: Partial<PeerFrom> & { app?: string }; offerId?: unknown; requestId?: unknown; file?: unknown };
    const from = this.checkFrom(ip, b.from);
    if (typeof b.offerId !== "string" || !/^[\w-]{8,64}$/.test(b.offerId)) throw new UserError("offerId is required");
    if (typeof b.file !== "string" || b.file.length > FILE_LIMIT) throw new UserError("file (the show file's text) is required");
    const busy = this.busy();
    if (busy) throw new UserError(`${busy} on ${this.node.name}: it cannot take another show now. Try again after the scene.`);
    if (this.rt.asks.some((x) => x.kind === "offer")) throw new UserError(`Another show is already waiting for an answer on ${this.node.name}`);
    // An offer that answers this computer's own Get is expected; any other is limited to one every 3 s per computer.
    const asked = typeof b.requestId === "string" && this.myRequests.has(b.requestId);
    const last = this.lastOffer.get(ip) ?? 0;
    if (!asked && Date.now() - last < 3000) throw new UserError("Too many offers: wait a moment");
    this.lastOffer.set(ip, Date.now());
    let summary: ShowSummary;
    try {
      summary = summarize(parseShowFile(b.file));
    } catch (e) {
      throw new UserError(`That is not a show this StageMics can open: ${e instanceof Error ? e.message : e}`);
    }
    const requested = typeof b.requestId === "string" && this.myRequests.delete(b.requestId);
    this.files.set(b.offerId, b.file);
    this.rt.asks.push({ id: b.offerId, kind: "offer", from, at: Date.now(), expires: Date.now() + ASK_MS, summary, requested });
    this.log(`${from.name} (${ip}) offers its show “${summary.name}”: waiting for an answer on this screen`);
    this.changed();
    return { offerId: b.offerId };
  }

  /** POST /api/peer/request: another StageMics would like this show. Only asks the operator. */
  requested(ip: string, body: unknown): { requestId: string } {
    const b = (body ?? {}) as { from?: Partial<PeerFrom> & { app?: string }; requestId?: unknown; httpPort?: unknown };
    const from = this.checkFrom(ip, b.from);
    if (typeof b.requestId !== "string" || !/^[\w-]{8,64}$/.test(b.requestId)) throw new UserError("requestId is required");
    const port = Number(b.httpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError("httpPort is required");
    if (this.rt.asks.some((x) => x.kind === "request" && x.from.ip === ip)) throw new UserError(`${this.node.name} is already asked by you: wait for its answer`);
    if (this.rt.asks.length >= 4) throw new UserError(`${this.node.name} has too many questions waiting`);
    this.rt.asks.push({ id: b.requestId, kind: "request", from, at: Date.now(), expires: Date.now() + ASK_MS, httpPort: port });
    this.log(`${from.name} (${ip}) asks for this show: waiting for an answer on this screen`);
    this.changed();
    return { requestId: b.requestId };
  }

  /** GET /api/peer/offer/<id> or /api/peer/request/<id>: what became of it. */
  outcome(id: string): { state: Transfer["state"]; message: string } | null {
    if (this.rt.asks.some((x) => x.id === id)) return { state: "waiting", message: "" };
    const o = this.outcomes.get(id);
    return o ? { state: o.state, message: o.message } : null;
  }

  private checkFrom(ip: string, f: (Partial<PeerFrom> & { app?: string }) | undefined): PeerFrom {
    if (!f || f.app !== "stagemics" || typeof f.name !== "string") throw new UserError("from (the StageMics asking) is required");
    return { id: String(f.id ?? "").slice(0, 64), name: f.name.slice(0, 60) || ip, host: String(f.host ?? "").slice(0, 80), ip: ip.replace(/^::ffff:/i, ""), version: String(f.version ?? "").slice(0, 24) };
  }

  // ---------------------------------------------------------------- LiveStage's running order

  /** import.livestage {from: network, peer}: LiveStage's scenes over the show network, no agent bridge needed. */
  async liveStageScenes(a: Args) {
    const p = this.peerOf(a, "livestage");
    return fromNetwork(await this.node.outline(p), p.name);
  }

  /** LiveStage apps the import dialog can offer. */
  liveStagePeers() {
    return this.node.st.peers.filter((p) => p.app === "livestage").map((p) => ({ id: p.id, name: p.name, host: p.host, ip: p.ip, show: p.show, version: p.version, outline: !!p.ctl }));
  }
}
