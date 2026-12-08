// StageNet in StageMics: announce this app on the show network, list StageMics / LiveStage / StageLight that
// answer, test a link, and ask LiveStage for its running order. The protocol is shared/stagenet.ts (the same
// file in all three apps); this is the Node side of it. Discovery is read-only: nothing here reaches the desk.
//
// Two sockets: `listen` on STAGENET_PORT shared with other apps on this computer (reuseAddr), hearing the
// broadcasts; `ctl` on a port of its own, sending everything and getting the answers meant for this app.
// SOUND_STAGENET=off turns it off; SOUND_STAGENET_PORT picks another port (tests).
// This computer's id and name (and addresses asked for by hand) are in <data>/stagenet.json, never in the show.

import { randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { existsSync, readFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import {
  STAGENET_BEAT_MS, STAGENET_MAX_BYTES, STAGENET_PORT, decodeStageNet, encodeStageNet, joinOutline, stageNetBroadcast, stageNetRank, StageNetTable,
  type StageNetHere, type StageNetMessage, type StageNetOutline, type StageNetPair, type StageNetPairAsk, type StageNetPeer,
} from "../../shared/stagenet.ts";
import { writeAtomic } from "./store.ts";

export interface StageNetStatus {
  listening: boolean;
  port: number;
  ctl: number;
  error: string | null;
  /** What this app announces. */
  self: StageNetHere | null;
  peers: StageNetPeer[];
  /** Addresses asked for by hand (another subnet). */
  manual: string[];
}

interface Saved {
  id: string;
  name: string;
  manual: string[];
}

export interface StageNetOptions {
  dataDir: string | null;
  /** What to announce, apart from id, name, host, addresses and ctl (filled in here). */
  here: () => Omit<StageNetHere, "t" | "id" | "name" | "host" | "addrs" | "ctl">;
  log: (m: string) => void;
  /** The list or the status changed: tell the screens. */
  changed: () => void;
  /** Another app asks to pair (`pair?`): `from` is the peer as last announced. Never approve here on its own. */
  onPairAsk?: (m: StageNetPairAsk, from: StageNetPeer, reply: { ip: string; port: number }) => void;
  port?: number;
}

export const computerName = () => hostname().replace(/\.local$/i, "") || "This computer";

/** This computer's IPv4 networks (address, netmask), show network first. */
function ipv4() {
  const out: { address: string; netmask: string }[] = [];
  for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) if (i.family === "IPv4" && !i.internal) out.push({ address: i.address, netmask: i.netmask });
  return out.sort((a, b) => stageNetRank(a.address) - stageNetRank(b.address));
}

export class StageNetNode {
  st: StageNetStatus;
  private table: StageNetTable;
  private saved: Saved;
  private file: string | null;
  private listen: dgram.Socket | null = null;
  private ctl: dgram.Socket | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private lastSent = "";
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private pings = new Map<number, (m: StageNetMessage) => void>();
  private outlines = new Map<number, { parts: StageNetOutline[]; done: (m: StageNetOutline) => void }>();
  private pairs = new Map<number, { from: string; done: (m: StageNetPair) => void }>();
  private n = 1;
  private port: number;
  private opts: StageNetOptions;

  constructor(opts: StageNetOptions) {
    this.opts = opts;
    this.port = opts.port ?? (Number(process.env.SOUND_STAGENET_PORT) || STAGENET_PORT);
    this.file = opts.dataDir ? join(opts.dataDir, "stagenet.json") : null;
    let saved: Partial<Saved> = {};
    try {
      if (this.file && existsSync(this.file)) saved = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      /* a fresh id is fine */
    }
    this.saved = {
      id: typeof saved.id === "string" && saved.id ? saved.id : randomUUID(),
      name: typeof saved.name === "string" ? saved.name.slice(0, 60) : "",
      manual: Array.isArray(saved.manual) ? saved.manual.filter((a) => typeof a === "string").slice(0, 20) : [],
    };
    if (saved.id !== this.saved.id) this.save();
    this.table = new StageNetTable(this.saved.id);
    this.st = { listening: false, port: this.port, ctl: 0, error: null, self: null, peers: [], manual: [...this.saved.manual] };
  }

  get id() {
    return this.saved.id;
  }
  get name() {
    return this.saved.name || computerName();
  }

  private save() {
    if (!this.file) return;
    try {
      writeAtomic(this.file, JSON.stringify(this.saved, null, 1));
    } catch (e) {
      this.opts.log(`show network: cannot save ${this.file}: ${e instanceof Error ? e.message : e}`);
    }
  }

  async start() {
    if (this.listen) return;
    const listen = dgram.createSocket({ type: "udp4", reuseAddr: true });
    const ctl = dgram.createSocket({ type: "udp4" });
    try {
      await Promise.all([
        new Promise<void>((ok, fail) => {
          listen.once("error", fail);
          listen.bind(this.port, () => {
            listen.removeListener("error", fail);
            ok();
          });
        }),
        new Promise<void>((ok, fail) => {
          ctl.once("error", fail);
          ctl.bind(0, () => {
            ctl.removeListener("error", fail);
            ok();
          });
        }),
      ]);
    } catch (e) {
      for (const s of [listen, ctl]) {
        try {
          s.close();
        } catch {
          /* not open */
        }
      }
      this.st.error = `UDP ${this.port} could not be opened (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): this computer cannot see the other show apps`;
      this.opts.log(`show network: ${this.st.error}`);
      this.opts.changed();
      return;
    }
    for (const s of [listen, ctl]) {
      s.setBroadcast(true);
      s.on("error", (e) => (this.st.error = e.message));
      s.on("message", (buf, r) => this.onPacket(buf, r));
    }
    this.listen = listen;
    this.ctl = ctl;
    this.st.listening = true;
    this.st.ctl = ctl.address().port;
    this.st.error = null;
    this.tick();
    this.broadcast({ t: "who", id: this.id, app: "stagemics" });
    for (const a of this.saved.manual) this.sendTo({ t: "who", id: this.id, app: "stagemics" }, a, this.port);
    this.beat = setInterval(() => this.tick(), STAGENET_BEAT_MS);
    this.beat.unref();
    this.opts.log(`show network: listening on UDP ${this.port}, announcing as “${this.name}”`);
  }

  close() {
    if (this.beat) clearInterval(this.beat);
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.beat = null;
    if (this.ctl) this.broadcast({ t: "bye", id: this.id });
    const socks = [this.listen, this.ctl];
    this.listen = this.ctl = null;
    this.st.listening = false;
    // Give the goodbye a moment to leave.
    setTimeout(() => socks.forEach((s) => {
      try {
        s?.close();
      } catch {
        /* closed */
      }
    }), 50).unref();
  }

  /** What this app announces now. */
  here(): StageNetHere {
    return { t: "here", id: this.id, name: this.name, host: computerName(), addrs: ipv4().map((i) => i.address).slice(0, 8), ctl: this.st.ctl, ...this.opts.here() };
  }

  /** Something announced may have changed (show name, desk, live scene): announce soon if it did. */
  changed() {
    if (!this.ctl || this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      const h = this.here();
      if (JSON.stringify(h) !== this.lastSent) this.announce(h);
    }, 300);
    this.changeTimer.unref();
  }

  private tick() {
    this.announce(this.here());
    for (const a of this.saved.manual) this.sendTo({ t: "who", id: this.id, app: "stagemics" }, a, this.port);
    if (this.table.expire(Date.now())) this.publish();
  }

  private announce(h: StageNetHere) {
    this.lastSent = JSON.stringify(h);
    this.st.self = h;
    this.broadcast(h);
  }

  private publish() {
    this.st.peers = this.table.list();
    this.opts.changed();
  }

  private sendTo(m: StageNetMessage, host: string, port: number) {
    if (!this.ctl) return;
    const buf = Buffer.from(encodeStageNet(m));
    if (buf.length > STAGENET_MAX_BYTES) this.opts.log(`show network: a ${m.t} message is ${buf.length} bytes, over ${STAGENET_MAX_BYTES}`);
    try {
      this.ctl.send(buf, port, host, () => {});
    } catch (e) {
      this.st.error = e instanceof Error ? e.message : String(e);
    }
  }

  private broadcast(m: StageNetMessage) {
    const targets = new Set<string>(["255.255.255.255"]);
    for (const i of ipv4()) {
      const b = stageNetBroadcast(i.address, i.netmask);
      if (b) targets.add(b);
    }
    for (const t of targets) this.sendTo(m, t, this.port);
  }

  private onPacket(buf: Buffer, r: dgram.RemoteInfo) {
    if (buf.length > STAGENET_MAX_BYTES * 4) return;
    const m = decodeStageNet(buf.toString("utf8"));
    if (!m || m.id === this.id) return;
    switch (m.t) {
      case "who":
        this.sendTo(this.here(), r.address, r.port);
        break;
      case "ping":
        this.sendTo({ t: "pong", id: this.id, n: m.n, app: "stagemics", version: this.opts.here().version }, r.address, r.port);
        break;
      case "pong":
        this.pings.get(m.n)?.(m);
        break;
      case "outline": {
        const w = this.outlines.get(m.req);
        if (w) w.done(m);
        break;
      }
      case "pair?": {
        // Only from an app that has announced itself, and only from the address it announced from.
        const from = this.table.peers.get(m.id);
        if (from && from.ip === r.address && from.app === m.app) this.opts.onPairAsk?.(m, from, { ip: r.address, port: r.port });
        break;
      }
      case "pair": {
        const w = this.pairs.get(m.req);
        if (w && w.from === m.id) w.done(m);
        break;
      }
      default:
        break;
    }
    if (m.t === "here" || m.t === "bye") {
      const manual = m.t === "here" && this.saved.manual.includes(r.address);
      if (this.table.heard(m, r.address, Date.now(), manual)) this.publish();
      else if (m.t === "here") this.st.peers = this.table.list();
    } else this.table.heard(m, r.address, Date.now());
  }

  peer(key: string): StageNetPeer | undefined {
    const k = key.trim();
    return this.table.peers.get(k) ?? this.table.list().find((p) => p.ip === k || p.name.toLowerCase() === k.toLowerCase());
  }

  /** StageNet ping to a peer's ctl port: the round trip in ms. */
  ping(p: StageNetPeer, timeoutMs = 2000): Promise<{ ok: true; ms: number; version: string } | { ok: false; error: string }> {
    if (!this.ctl) return Promise.resolve({ ok: false, error: "The show network is off on this computer" });
    if (!p.ctl) return Promise.resolve({ ok: false, error: `${p.name} did not say where to ping it` });
    const n = this.n++;
    const t0 = performance.now();
    return new Promise((done) => {
      const t = setTimeout(() => {
        this.pings.delete(n);
        done({ ok: false, error: `No answer from ${p.name} at ${p.ip} within ${timeoutMs / 1000} s` });
      }, timeoutMs);
      this.pings.set(n, (m) => {
        clearTimeout(t);
        this.pings.delete(n);
        done({ ok: true, ms: Math.round((performance.now() - t0) * 10) / 10, version: m.t === "pong" ? m.version : "" });
      });
      this.sendTo({ t: "ping", id: this.id, n }, p.ip, p.ctl);
    });
  }

  /** Ask a LiveStage for its running order (read-only). */
  outline(p: StageNetPeer, timeoutMs = 4000): Promise<NonNullable<ReturnType<typeof joinOutline>>> {
    if (!this.ctl) return Promise.reject(new Error("The show network is off on this computer"));
    if (p.app !== "livestage") return Promise.reject(new Error(`${p.name} is not LiveStage`));
    const req = this.n++;
    return new Promise((ok, fail) => {
      const parts: StageNetOutline[] = [];
      const t = setTimeout(() => {
        this.outlines.delete(req);
        fail(new Error(parts.length ? `LiveStage on ${p.name} sent ${parts.length} of ${parts[0].parts} parts of its running order: try again` : `LiveStage on ${p.name} (${p.ip}) did not send its running order. Is it a LiveStage with the show network (StageNet)? Otherwise import its show file.`));
      }, timeoutMs);
      this.outlines.set(req, {
        parts,
        done: (m) => {
          if (!parts.some((x) => x.part === m.part)) parts.push(m);
          const all = joinOutline(parts);
          if (!all) return;
          clearTimeout(t);
          this.outlines.delete(req);
          ok(all);
        },
      });
      this.sendTo({ t: "outline?", id: this.id, req }, p.ip, p.ctl);
    });
  }

  /** Ask a peer to pair (`pair?` to its ctl port) and wait for its operator's answer. */
  pair(p: StageNetPeer, ask: Omit<StageNetPairAsk, "t" | "id" | "app" | "name" | "req">, timeoutMs = 60_000): Promise<StageNetPair | null> {
    if (!this.ctl) return Promise.reject(new Error("The show network is off on this computer"));
    if (!p.ctl) return Promise.reject(new Error(`${p.name} did not say where to reach it`));
    const req = this.n++;
    return new Promise((ok) => {
      const t = setTimeout(() => {
        this.pairs.delete(req);
        ok(null);
      }, timeoutMs);
      this.pairs.set(req, {
        from: p.id,
        done: (m) => {
          clearTimeout(t);
          this.pairs.delete(req);
          ok(m);
        },
      });
      this.sendTo({ t: "pair?", id: this.id, app: "stagemics", name: this.name, req, ...ask }, p.ip, p.ctl);
    });
  }

  /** Answer a `pair?` (to the address and port it came from). */
  answerPair(to: { ip: string; port: number }, m: Omit<StageNetPair, "t" | "id">) {
    this.sendTo({ t: "pair", id: this.id, ...m }, to.ip, to.port);
  }

  /** Wait for an app to announce itself from an address (after `who` to an address typed by hand). */
  async waitFor(ip: string, app: StageNetPeer["app"], timeoutMs = 3000): Promise<StageNetPeer | undefined> {
    this.sendTo({ t: "who", id: this.id, app: "stagemics" }, ip, this.port);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const p = this.table.list().find((x) => x.app === app && (x.ip === ip || x.addrs.includes(ip)));
      if (p) return p;
      await new Promise((r) => setTimeout(r, 100));
    }
    return undefined;
  }

  setName(name: string) {
    this.saved.name = name.trim().slice(0, 60);
    this.save();
    this.changed();
  }

  /** Ask an address by hand (a computer on another subnet); kept and asked again every beat. */
  addManual(address: string) {
    const a = address.trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(a) || a.split(".").some((x) => Number(x) > 255)) throw new Error("Give an IPv4 address like 192.168.1.20");
    if (!this.saved.manual.includes(a)) this.saved.manual.push(a);
    this.saved.manual = this.saved.manual.slice(-20);
    this.st.manual = [...this.saved.manual];
    this.save();
    this.sendTo({ t: "who", id: this.id, app: "stagemics" }, a, this.port);
  }
  forgetManual(address: string) {
    this.saved.manual = this.saved.manual.filter((x) => x !== address.trim());
    this.st.manual = [...this.saved.manual];
    this.save();
  }
}
