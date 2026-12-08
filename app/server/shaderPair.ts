// Pairing StageMics with Shader's video recorder over the show network (docs/SHADER-STAGENET.md), instead of
// pasting Shader's key: Request connection here → Allow on Shader, or Shader asks → Allow here.
//  · Never approved on its own: a request always waits for the operator on the receiving computer.
//  · One request at a time per Shader; requests only from a Shader that announced itself, from that address.
//  · The key arrives once, unicast, and goes straight into settings.shader. It is never logged, put in the
//    runtime the screens see, in status, MCP results, the StageNet announcement or a show file.
//  · Follow by id: the paired Shader's StageNet id is kept (settings.shader.peerId); when it announces a new
//    address (DHCP), the link's host follows it.

import { randomInt } from "node:crypto";
import type { StageNetPairAsk, StageNetPeer } from "../../shared/stagenet.ts";
import { UserError } from "./errors.ts";
import type { Engine } from "./engine.ts";
import type { StageNetNode } from "./stagenet.ts";

/** How long a request waits for an answer, either way. */
export const PAIR_MS = Number(process.env.SOUND_SHADER_PAIR_MS) || 60_000;

/** A Shader asking to receive this StageMics' markers, waiting for the operator. */
export interface ShaderPairAsk {
  id: string;
  from: { id: string; name: string; ip: string; version: string };
  code: string;
  at: number;
  expires: number;
}
/** This StageMics' own request to a Shader. */
export interface ShaderPairing {
  peer: { id: string; name: string; ip: string };
  code: string;
  state: "waiting" | "connected" | "declined" | "timeout" | "failed";
  message: string;
  at: number;
}

const code = () => String(randomInt(0, 10000)).padStart(4, "0");

export class ShaderPairs {
  asks: ShaderPairAsk[] = [];
  pairing: ShaderPairing | null = null;
  /** What each waiting ask carries that the screens must not see. */
  private secret = new Map<string, { key: string; port: number; req: number; reply: { ip: string; port: number } }>();
  private engine: Engine;
  private node: StageNetNode;
  private log: (m: string) => void;
  private changed: () => void;
  private timer: ReturnType<typeof setInterval>;

  constructor(o: { engine: Engine; node: StageNetNode; log: (m: string) => void; changed: () => void }) {
    this.engine = o.engine;
    this.node = o.node;
    this.log = o.log;
    this.changed = o.changed;
    this.timer = setInterval(() => this.expire(), 2000);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
  }

  private expire() {
    const now = Date.now();
    for (const a of [...this.asks]) if (a.expires <= now) this.settle(a, false, "No answer on StageMics in time");
  }

  /** Store a key and address from a pairing and switch the link on (never logs the key). */
  private store(p: { id: string; ip: string }, port: number, key: string, can: string[] | null = null) {
    this.engine.run("settings.shader", { host: p.ip, port, key, enabled: true, peerId: p.id, can }, "ui");
  }

  // ---------------------------------------------------------------- this StageMics asks

  /** Request connection: to a discovered Shader (peer) or one at a typed address. Resolves when it is settled. */
  async request(a: { peer?: unknown; address?: unknown }) {
    let p: StageNetPeer | undefined;
    if (typeof a.peer === "string" && a.peer.trim()) {
      p = this.node.peer(a.peer);
      if (!p) throw new UserError(`No Shader called “${a.peer}” on the show network right now`);
    } else if (typeof a.address === "string" && a.address.trim()) {
      const ip = a.address.trim();
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new UserError("Give Shader's IPv4 address, like 172.16.10.88");
      try {
        this.node.addManual(ip);
      } catch (e) {
        throw new UserError(e instanceof Error ? e.message : String(e));
      }
      p = await this.node.waitFor(ip, "shader");
      if (!p) throw new UserError(`No Shader with the show network answered at ${ip}. Is it open, on a version with the show network?`);
    } else throw new UserError("peer or address is required");
    if (p.app !== "shader") throw new UserError(`${p.name} is not Shader`);
    if (this.pairing?.state === "waiting") throw new UserError(`Already waiting for ${this.pairing.peer.name} to answer (code ${this.pairing.code})`);
    const c = code();
    const pairing: ShaderPairing = { peer: { id: p.id, name: p.name, ip: p.ip }, code: c, state: "waiting", message: `Waiting for approval on ${p.name}… code ${c}`, at: Date.now() };
    this.pairing = pairing;
    this.changed();
    this.log(`shader: asked ${p.name} (${p.ip}) to connect, code ${c}`);
    const peer = p;
    void this.node
      .pair(peer, { service: "markers", code: c }, PAIR_MS)
      .then((m) => {
        if (this.pairing !== pairing) return;
        if (!m) Object.assign(pairing, { state: "timeout", message: `No answer from ${peer.name}` });
        else if (!m.ok) Object.assign(pairing, { state: "declined", message: `${peer.name} declined${m.reason ? `: ${m.reason}` : ""}` });
        else if (!m.key || !m.port) Object.assign(pairing, { state: "failed", message: `${peer.name} said yes but sent no key or port: update Shader` });
        else {
          // The address it answers from now, in case it moved while asking.
          this.store({ id: peer.id, ip: this.node.peer(peer.id)?.ip ?? peer.ip }, m.port, m.key, m.can ?? ["markers"]);
          Object.assign(pairing, { state: "connected", message: `Connected to ${peer.name}${m.can?.includes("record") ? " (it may also start recordings)" : ""}` });
        }
        pairing.at = Date.now();
        this.log(`shader: ${pairing.message}`);
        this.changed();
      })
      .catch((e: unknown) => {
        Object.assign(pairing, { state: "failed", message: e instanceof Error ? e.message : String(e), at: Date.now() });
        this.changed();
      });
    return { state: pairing.state, code: c, message: pairing.message };
  }

  // ---------------------------------------------------------------- a Shader asks

  /** `pair?` from a Shader: put it in front of the operator. Never approved here. */
  incoming(m: StageNetPairAsk, from: StageNetPeer, reply: { ip: string; port: number }) {
    if (m.app !== "shader" || m.service !== "markers") return;
    // One waiting request per Shader: more from it are ignored until that one is answered.
    if (this.asks.some((x) => x.from.id === from.id)) return;
    if (!m.key || !m.port) return this.node.answerPair(reply, { req: m.req, ok: false, reason: "Send the pairing key and recorder port with the request" });
    const id = `${from.id}:${m.req}`;
    this.secret.set(id, { key: m.key, port: m.port, req: m.req, reply });
    this.asks.push({ id, from: { id: from.id, name: from.name, ip: from.ip, version: from.version }, code: m.code, at: Date.now(), expires: Date.now() + PAIR_MS });
    this.log(`shader: ${from.name} (${from.ip}) asks to receive scene markers, code ${m.code}: waiting for the operator`);
    this.changed();
  }

  /** The operator answered a Shader's request. */
  answer(id: string, allow: boolean) {
    const a = this.asks.find((x) => x.id === id);
    if (!a) throw new UserError("That request is no longer waiting (answered, or it expired)");
    return this.settle(a, allow, "Declined");
  }

  private settle(a: ShaderPairAsk, allow: boolean, reason: string) {
    const s = this.secret.get(a.id);
    this.asks = this.asks.filter((x) => x !== a);
    this.secret.delete(a.id);
    if (!s) {
      this.changed();
      return { ok: false };
    }
    if (allow) {
      this.store({ id: a.from.id, ip: a.from.ip }, s.port, s.key);
      this.node.answerPair(s.reply, { req: s.req, ok: true });
      this.log(`shader: allowed ${a.from.name} (${a.from.ip}): scene markers go there now`);
    } else {
      this.node.answerPair(s.reply, { req: s.req, ok: false, reason });
      this.log(`shader: ${a.from.name}'s request: ${reason}`);
    }
    this.changed();
    return { ok: true, allowed: allow };
  }

  // ---------------------------------------------------------------- follow the paired Shader

  /** The peer list changed: if the paired Shader announces a new address, send markers there. */
  follow(peers: StageNetPeer[]) {
    const sh = this.engine.settings.shader;
    if (!sh.peerId) return;
    const p = peers.find((x) => x.id === sh.peerId);
    if (!p || p.ip === sh.host) return;
    this.log(`shader: ${p.name} moved from ${sh.host} to ${p.ip}; following it`);
    this.engine.run("settings.shader", { host: p.ip, peerId: p.id }, "ui");
  }
}
