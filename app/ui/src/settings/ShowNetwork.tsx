// The show network on the operator screen (shared/stagenet.ts, app/server/peers.ts):
//  · ShowNetworkCard (Settings → General): every StageMics, LiveStage and StageLight on the network, their
//    version, show and links, Test the link, Send my show / Get its show to another StageMics.
//  · PeerAsks (always mounted): a question from another StageMics ("wants to send you its show"), answered here.
//  · DeskPeers (Settings → Desk & mics): other StageMics on the network and the desk each uses, so the address
//    is picked instead of typed, and two computers driving one desk are seen at once.

import { useEffect, useRef, useState } from "react";
import type { StageNetPeer } from "../../../../shared/stagenet.ts";
import type { PeerAsk, Transfer } from "../../../server/peers.ts";
import { EditText } from "../build/BuildMode.tsx";
import { Card } from "../build/BuildMode.tsx";
import { cmd, toast, useOp } from "../lib/store.ts";
import { ask, Dot, cx, fmtTime } from "../lib/ui.tsx";

/** One empty list for store selectors: a fresh [] on every read would re-render forever (StageNet off). */
const NONE: never[] = [];

const APP_NAME: Record<string, string> = { stagemics: "StageMics", livestage: "LiveStage", stagelight: "StageLight", shader: "Shader" };
const LINK_NAME: Record<string, string> = { stagemics: "StageMics", livestage: "LiveStage", stagelight: "StageLight", dlive: "dLive", artnet: "Art-Net", shader: "Shader" };

interface TestResult {
  ok: boolean;
  message: string;
}

const linkColor = (ok: boolean | null) => (ok === true ? "#B8F25C" : ok === false ? "#FF6B5E" : "#5A6273");

function PeerRow({ p, me }: { p: StageNetPeer; me: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const live = useOp((s) => !!s.runtime?.activeSceneId);
  const run = async (what: string, f: () => Promise<unknown>) => {
    setBusy(what);
    try {
      await f();
    } catch {
      /* toast shown */
    } finally {
      setBusy(null);
    }
  };
  const sendShow = () =>
    run("send", async () => {
      if (!(await ask(`Send this show (“${me}”) to ${p.name}? Someone at ${p.name} has to answer Import before it replaces their show “${p.show ?? "?"}”.`, { ok: "Send my show", danger: false }))) return;
      await cmd("peer.sendShow", { peer: p.id });
      toast(`Sent: waiting for ${p.name} to answer`);
    });
  const getShow = () =>
    run("get", async () => {
      if (!(await ask(`Ask ${p.name} for its show “${p.show ?? "?"}”? Someone there has to say Send; then you will see what is in it and choose whether to open it here.`, { ok: "Ask for it", danger: false }))) return;
      await cmd("peer.getShow", { peer: p.id });
      toast(`Asked ${p.name}`);
    });
  return (
    <div className="flex flex-col gap-2 rounded-2xl bg-well p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Dot color="#B8F25C" />
        <span className="text-[16px] font-black">{p.name}</span>
        <span className="rounded-full bg-chip px-2 py-0.5 text-[12px] font-black text-soft">{APP_NAME[p.app] ?? p.app} {p.version}</span>
        {p.showMachine && <span className="rounded-full bg-coral-bg px-2 py-0.5 text-[12px] font-black text-coral-text">show machine</span>}
        {p.busy && <span className="rounded-full bg-chip px-2 py-0.5 text-[12px] font-black text-amber">{p.busy}</span>}
        {p.manual && <span className="text-[12px] font-bold text-ghost">added by hand</span>}
      </div>
      <span className="text-[13px] font-bold text-muted">
        {p.host && p.host !== p.name ? `${p.host} · ` : ""}
        <span className="font-mono">{p.ip}</span>
        {Object.keys(p.ports).length ? ` · ${Object.entries(p.ports).map(([k, v]) => `${k} ${v}`).join(", ")}` : ""}
        {p.show ? ` · “${p.show}”` : ""}
      </span>
      {p.status && <span className="text-[13px] font-extrabold text-soft">{p.status}</span>}
      {p.links.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {p.links.map((l, i) => (
            <span key={i} className="inline-flex items-center gap-1.5 text-[12px] font-bold text-dim" title={l.ok === null ? "not known" : l.ok ? "answering" : "not answering"}>
              <Dot color={linkColor(l.ok)} size={7} />→ {LINK_NAME[l.to] ?? l.to} <span className="font-mono">{l.target}</span>
            </span>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={!!busy} title="Read-only: a ping, plus the app's own hello. Nothing reaches a desk." onClick={() => void run("test", async () => setTest(await cmd<TestResult>("network.test", { peer: p.id })))} className="rounded-[12px] bg-chip px-3 py-1.5 text-[13px] font-black disabled:opacity-50">
          {busy === "test" ? "Testing…" : "Test the link"}
        </button>
        {p.app === "stagemics" && (
          <>
            <button type="button" disabled={!!busy} onClick={() => void sendShow()} className="rounded-[12px] bg-chip px-3 py-1.5 text-[13px] font-black disabled:opacity-50">
              Send my show
            </button>
            <button type="button" disabled={!!busy || live} title={live ? "End the live scene first" : undefined} onClick={() => void getShow()} className="rounded-[12px] bg-chip px-3 py-1.5 text-[13px] font-black disabled:opacity-50">
              Get its show
            </button>
          </>
        )}
      </div>
      {test && <span role="status" className={cx("text-[13px] font-extrabold", test.ok ? "text-lime" : "text-coral-text")}>{test.message}</span>}
    </div>
  );
}

const TRANSFER_COLOR: Record<Transfer["state"], string> = { asking: "text-amber", waiting: "text-amber", sent: "text-lime", accepted: "text-lime", declined: "text-soft", failed: "text-coral-text", expired: "text-soft" };

export function ShowNetworkCard() {
  const net = useOp((s) => s.runtime?.network);
  const show = useOp((s) => s.show);
  const [addr, setAddr] = useState("");
  if (!net) {
    return (
      <Card title="Show network">
        <span className="text-sm font-extrabold text-muted">Off on this computer (SOUND_STAGENET=off).</span>
      </Card>
    );
  }
  const color = net.listening ? "#B8F25C" : "#FF6B5E";
  return (
    <Card title="Show network" right={<span className="inline-flex items-center gap-2 text-[13px] font-black" style={{ color }}><Dot color={color} />{net.listening ? `${net.peers.length} found` : "off"}</span>}>
      <ThisComputer />
      <span className="text-sm font-extrabold text-muted">
        StageMics, LiveStage and StageLight find each other here by themselves: no addresses to type. In LiveStage, pick this StageMics from its list (Settings → StageMics). Test the link only asks (a ping); it never changes a show or the desk.
      </span>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[15px] font-extrabold">This computer is called</span>
        <EditText value={net.self?.name ?? ""} onCommit={(v) => void cmd("network.name", { name: v })} className="field h-10 w-[200px] px-2 text-base" ariaLabel="Name on the show network" placeholder="computer name" maxLength={60} />
      </div>
      {net.error && <span className="text-sm font-black text-coral-text">{net.error}</span>}
      {net.self && (
        <span className="text-[13px] font-bold text-dim">
          Announcing “{net.self.name}” on {net.self.addrs.join(", ") || "no network"} · UDP {net.port}{net.self.busy ? ` · ${net.self.busy}` : ""}
        </span>
      )}
      {net.asks.length > 0 && <span className="text-sm font-black text-amber">{net.asks.length} question{net.asks.length === 1 ? "" : "s"} from another StageMics waiting (see the dialog).</span>}
      <div className="flex flex-col gap-2">
        {net.peers.length ? net.peers.map((p) => <PeerRow key={p.id} p={p} me={show?.name ?? ""} />) : <span className="rounded-2xl bg-well p-3 text-sm font-extrabold text-muted">Nothing found yet. The other apps need a version with the show network, on the same network (or add their address below), and the computer's firewall must let them in.</span>}
      </div>
      {net.transfers.length > 0 && (
        <div className="flex flex-col gap-1 rounded-2xl bg-well p-3">
          {[...net.transfers].reverse().map((t) => (
            <span key={t.id} className={cx("text-[13px] font-extrabold", TRANSFER_COLOR[t.state])}>
              <span className="font-mono text-ghost">{fmtTime(t.at)}</span> {t.dir === "send" ? "Send to" : "Get from"} {t.peer.name}: {t.message}
            </span>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <input className="field h-10 w-[180px] text-sm" placeholder="Another subnet: 10.0.5.20" value={addr} onChange={(e) => setAddr(e.target.value)} aria-label="Address to ask" />
        <button type="button" disabled={!addr.trim()} onClick={() => void cmd("network.add", { address: addr.trim() }).then(() => setAddr(""), () => {})} className="rounded-[12px] bg-chip px-3 py-2 text-[13px] font-black disabled:opacity-40">
          Ask this address
        </button>
        {net.manual.map((a) => (
          <button key={a} type="button" title="Stop asking this address" onClick={() => void cmd("network.forget", { address: a })} className="rounded-full bg-chip px-3 py-1 font-mono text-[12px] font-bold text-soft">
            {a} ×
          </button>
        ))}
      </div>
    </Card>
  );
}

/** A question from another StageMics, on top of whatever screen is open. */
export function PeerAsks() {
  const asks = useOp((s) => s.runtime?.network?.asks);
  const live = useOp((s) => (s.runtime?.activeSceneId ? "A scene is live" : s.runtime?.rec.state === "recording" ? "Recording" : null));
  const showName = useOp((s) => s.show?.name);
  const [busy, setBusy] = useState(false);
  const q: PeerAsk | undefined = asks?.[0];
  if (!q) return null;
  const answer = async (accept: boolean) => {
    setBusy(true);
    try {
      await cmd("peer.answer", { id: q.id, accept });
      if (accept) toast(q.kind === "offer" ? `Opened “${q.summary?.name}”` : `Sent this show to ${q.from.name}`);
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };
  const s = q.summary;
  return (
    <div className="fixed inset-0 z-[55] flex items-center justify-center bg-[rgba(5,7,10,0.72)] p-6">
      <div role="alertdialog" aria-label="Another StageMics" className="flex w-full max-w-[520px] flex-col gap-4 rounded-[28px] border border-line2 bg-card p-7">
        <span className="text-[13px] font-black text-muted">
          From {q.from.name} · <span className="font-mono">{q.from.ip}</span> · StageMics {q.from.version}
        </span>
        {q.kind === "offer" && s ? (
          <>
            <p className="text-[19px] leading-snug font-black">
              {q.requested ? `${q.from.name} sent the show you asked for.` : `${q.from.name} wants to send you its show.`} Open “{s.name}” in place of “{showName}”?
            </p>
            <span className="text-[15px] font-extrabold text-soft">
              {s.scenes} scenes, {s.cues} cues, {s.characters} characters{s.photos ? ` (${s.photos} with photos)` : ""}, {s.presets} effect presets, {s.mics} mics.
            </span>
            <span className="text-[14px] font-extrabold text-muted">The current show is kept as a backup. Nothing is sent to the desk, and this computer keeps its own desk address.</span>
            {live && <span className="text-[14px] font-black text-amber">{live}: end it first, or say Not now.</span>}
          </>
        ) : (
          <>
            <p className="text-[19px] leading-snug font-black">{q.from.name} asks for this show (“{showName}”). Send it?</p>
            <span className="text-[14px] font-extrabold text-muted">It gets a copy with photos; nothing changes here. Someone there still chooses whether to open it.</span>
          </>
        )}
        <div className="flex justify-end gap-3">
          <button type="button" disabled={busy} onClick={() => void answer(false)} className="rounded-2xl bg-chip px-5 py-3 text-base font-black">
            Not now
          </button>
          <button type="button" disabled={busy || (q.kind === "offer" && !!live)} onClick={() => void answer(true)} className={cx("rounded-2xl px-5 py-3 text-base font-black disabled:opacity-50", q.kind === "offer" ? "bg-coral text-ink" : "bg-lime text-ink")}>
            {q.kind === "offer" ? "Open this show" : "Send my show"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Other StageMics and the desk each one uses: pick the address, and see two computers on one desk. */
export function DeskPeers({ host, port }: { host: string; port: number }) {
  const peers = useOp((s) => s.runtime?.network?.peers ?? NONE);
  const mics = peers.filter((p) => p.app === "stagemics");
  if (!mics.length) return null;
  const desk = (p: StageNetPeer) => p.links.find((l) => l.to === "dlive");
  const mine = `${host}:${port}`;
  const clash = mics.filter((p) => p.showMachine && desk(p)?.target === mine);
  return (
    <div className="flex w-full flex-col gap-2 rounded-2xl bg-well p-3">
      <span className="text-[13px] font-black text-muted">Other StageMics on the show network</span>
      {clash.length > 0 && (
        <span className="text-[14px] font-black text-coral-text">
          {clash.map((p) => p.name).join(", ")} {clash.length === 1 ? "is" : "are"} already connected to this desk ({mine}). Two StageMics driving one desk fight over the mics: keep this one in dry run.
        </span>
      )}
      {mics.map((p) => {
        const d = desk(p);
        const [h, pt] = (d?.target ?? "").split(":");
        return (
          <div key={p.id} className="flex flex-wrap items-center gap-2 text-[14px] font-extrabold">
            <Dot color={linkColor(d?.ok ?? null)} size={8} />
            <span className="font-black">{p.name}</span>
            <span className="text-muted">{p.status}</span>
            {d && d.target !== mine && h && (
              <button type="button" onClick={() => void ask(`Use the desk address ${p.name} uses (${d.target})? This only changes the address; dry run stays as it is.`, { ok: "Use this address", danger: false }).then((y) => y && cmd("settings.desk", { host: h, port: Number(pt) || 51325 }))} className="rounded-[12px] bg-chip px-3 py-1 text-[13px] font-black">
                Use {d.target}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- Shader pairing (docs/SHADER-STAGENET.md)

/** In the Shader card: the Shaders on the show network, Request connection (or a typed address), and how it went. */
export function ShaderPair() {
  const peers = useOp((s) => s.runtime?.network?.peers ?? NONE);
  const pairing = useOp((s) => s.runtime?.network?.shaderPairing ?? null);
  const sh = useOp((s) => s.settings!.shader);
  const listening = useOp((s) => !!s.runtime?.network?.listening);
  const [addr, setAddr] = useState("");
  const [busy, setBusy] = useState(false);
  const shaders = peers.filter((p) => p.app === "shader");
  const request = async (args: Record<string, unknown>) => {
    setBusy(true);
    try {
      await cmd("shader.pair", args);
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };
  const waiting = pairing?.state === "waiting";
  if (!listening) return null;
  return (
    <div className="flex flex-col gap-2 rounded-2xl bg-well p-3">
      <span className="text-[13px] font-black text-muted">Shader on the show network: Request connection, then Allow on the Shader computer (no key to paste)</span>
      {shaders.length ? (
        shaders.map((p) => {
          const paired = sh.peerId === p.id;
          return (
            <div key={p.id} className="flex flex-wrap items-center gap-2 text-[14px] font-extrabold">
              <Dot color="#B8F25C" size={8} />
              <span className="font-black">{p.name}</span>
              <span className="font-mono text-[13px] text-muted">{p.ip}</span>
              <span className="text-[13px] text-dim">Shader {p.version}</span>
              {p.status && <span className="text-[13px] text-soft">{p.status}</span>}
              {paired ? (
                <span className="rounded-full bg-[#1B2A12] px-2 py-0.5 text-[12px] font-black text-lime">paired</span>
              ) : (
                <button type="button" disabled={busy || waiting} onClick={() => void request({ peer: p.id })} className="rounded-[12px] bg-chip px-3 py-1 text-[13px] font-black disabled:opacity-50">
                  Request connection
                </button>
              )}
            </div>
          );
        })
      ) : (
        <span className="text-[13px] font-bold text-muted">No Shader with the show network found yet. Type its address to ask it directly:</span>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <input className="field h-9 w-[220px] text-sm" placeholder="Shader's IP: 172.16.10.88" value={addr} onChange={(e) => setAddr(e.target.value)} aria-label="Shader address" />
        <button type="button" disabled={busy || waiting || !addr.trim()} onClick={() => void request({ address: addr.trim() })} className="rounded-[12px] bg-chip px-3 py-1.5 text-[13px] font-black disabled:opacity-40">
          Request connection
        </button>
      </div>
      {pairing && (
        <span role="status" className={cx("text-[14px] font-black", pairing.state === "connected" ? "text-lime" : pairing.state === "waiting" ? "text-amber" : "text-coral-text")}>
          {pairing.message}
          {waiting && <span className="ml-2 rounded-lg bg-chip px-2 py-0.5 font-mono text-[15px] text-text">{pairing.code}</span>}
        </span>
      )}
    </div>
  );
}

/** A Shader asks to receive this StageMics' markers: the operator answers (always mounted; never approved on its own). */
export function ShaderAsks() {
  const asks = useOp((s) => s.runtime?.network?.shaderAsks);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    const a = asks?.find((x) => !seen.current.has(x.id));
    if (!a) return;
    seen.current.add(a.id);
    void ask(`Shader “${a.from.name}” (${a.from.ip}) asks to receive this StageMics' scene markers. Code ${a.code}. Allow only if Shader shows the same code.`, { ok: "Allow", cancel: "Deny", danger: false }).then((allow) =>
      cmd("shader.answer", { id: a.id, allow }).then(() => allow && toast(`Scene markers now go to ${a.from.name}`), () => {}),
    );
  }, [asks]);
  return null;
}

/** This computer's own addresses (show network first) and the ports others need: what to type on the other end. */
export function ThisComputer({ ports = ["osc", "http", "stagenet"] }: { ports?: ("osc" | "http" | "stagenet")[] }) {
  const lan = useOp((s) => s.runtime?.lan ?? NONE);
  const osc = useOp((s) => s.runtime?.osc);
  const net = useOp((s) => s.runtime?.network);
  const http = Number(location.port) || (location.protocol === "https:" ? 443 : 80);
  const parts = [
    ports.includes("osc") && osc?.status === "listening" ? `OSC ${osc.port}` : null,
    ports.includes("http") ? `HTTP ${http}` : null,
    ports.includes("stagenet") && net?.listening ? `StageNet ${net.port}` : null,
  ].filter(Boolean);
  const [first, ...rest] = lan;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-2xl bg-well px-3 py-2 text-[14px] font-extrabold">
      <span className="text-muted">This computer:</span>
      <span className="font-mono font-black text-text">{first?.address ?? "no network"}</span>
      {parts.length > 0 && <span className="font-mono text-soft">· {parts.join(" · ")}</span>}
      {rest.length > 0 && <span className="w-full font-mono text-[12px] text-ghost">also {rest.map((l) => `${l.address} (${l.name})`).join(", ")}</span>}
    </div>
  );
}
