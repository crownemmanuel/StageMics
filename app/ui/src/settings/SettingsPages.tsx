// Settings screen pages: General (show, this computer, network control, Shader, app, log), Desk & mics
// (connection, dry run switch, mic → desk input table) and Backstage (QR code, cloud sync, mic chart).

import { useEffect, useMemo, useRef, useState } from "react";
import { backstageView, holderOf, micLive } from "../../../server/logic.ts";
import { GreenroomControls } from "../greenroom/Controls.tsx";
import { Card, EditText } from "../build/BuildMode.tsx";
import { cmd, toast, useOp } from "../lib/store.ts";
import { ask, Dot, Icon, cx, fmtTime } from "../lib/ui.tsx";
import { inDesktopApp } from "../lib/updater.ts";
import { BackstageQr } from "../show/BackstageDialog.tsx";
import { DeskPeers, ShaderPair, ShowNetworkCard, ThisComputer } from "./ShowNetwork.tsx";
import { openShaderStart } from "./ShaderRecord.tsx";

// ---------------------------------------------------------------- desk

export function DeskPage() {
  const show = useOp((s) => s.show)!;
  const rt = useOp((s) => s.runtime)!;
  const settings = useOp((s) => s.settings)!;
  const pending = useOp((s) => s.pending);
  const [busy, setBusy] = useState(false);
  const d = settings.desk;
  const dry = d.mode === "dry";
  // The link flips connecting ↔ offline while it retries, and clears its error on each try: remember the
  // last failure so the "no dLive answering" message stays up until it really connects.
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (dry || rt.desk.status === "connected") setFailed(null);
    else if (rt.desk.status === "offline") setFailed(rt.desk.error ?? "no answer");
  }, [dry, rt.desk.status, rt.desk.error]);
  useEffect(() => setFailed(null), [d.host, d.port]);
  const color = dry ? "#A78BFA" : rt.desk.status === "connected" ? "#B8F25C" : rt.desk.status === "connecting" ? "#FFB547" : "#FF6B5E";
  const detect = async () => {
    setBusy(true);
    try {
      const r = await cmd<{ found: number; changed: { mic: number; channel: number; name: string }[]; namesRead: number }>("mics.detect");
      toast(r.changed.length ? `Mapped ${r.changed.map((c) => `mic ${c.mic} → In ${c.channel} ${c.name}`).join(", ")}` : `Found ${r.found} mics by name; nothing to change`);
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <h1 className="text-[40px] leading-[1.1] font-black">Desk & mics</h1>
      <ThisComputer ports={["http", "stagenet"]} />
      <Card title="Connection" right={<span className="inline-flex items-center gap-2 rounded-full bg-card px-3 py-1.5 text-[13px] font-black"><Dot color={color} size={9} />{dry ? "dry run" : rt.desk.status}</span>}>
        <div className="flex rounded-full bg-well p-1 self-start">
          {(["desk", "dry"] as const).map((m) => (
            <button key={m} type="button" onClick={() => void (m === "desk" ? ask(`Connect to the dLive at ${d.host}? From now on cues and buttons mute and unmute its channels.`, { ok: "Connect to the desk" }) : Promise.resolve(true)).then((y) => y && cmd("settings.desk", { mode: m }))} className={cx("rounded-full px-5 py-2.5 text-[15px]", d.mode === m ? "bg-text font-black text-ink" : "font-extrabold text-dim")}>
              {m === "desk" ? "dLive desk" : "Dry run (no desk)"}
            </button>
          ))}
        </div>
        {dry && (
          <div className="rounded-2xl bg-violet-bg px-4 py-3 text-[15px] font-extrabold text-violet-text">
            StageMics is in <b className="font-black">dry run</b>: it sends nothing to the desk, and this screen plays the desk instead. It stays that way until you choose <b className="font-black">dLive desk</b> above.
          </div>
        )}
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1.5 text-[13px] font-extrabold text-muted">
            MixRack address
            <EditText value={d.host} onCommit={(v) => v && void cmd("settings.desk", { host: v })} className="field w-[200px]" ariaLabel="Desk address" />
          </label>
          <label className="flex flex-col gap-1.5 text-[13px] font-extrabold text-muted">
            Port
            <EditText value={String(d.port)} onCommit={(v) => void cmd("settings.desk", { port: Number(v) })} className="field w-[110px]" ariaLabel="Desk port" />
          </label>
          <label className="flex flex-col gap-1.5 text-[13px] font-extrabold text-muted">
            Base MIDI channel
            <select className="field w-[120px]" value={d.baseChannel} onChange={(e) => void cmd("settings.desk", { baseChannel: Number(e.target.value) })}>
              {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          {!dry && (
            <button type="button" onClick={() => void cmd("desk.reconnect")} className="h-11 rounded-[14px] bg-chip px-4 text-[15px] font-black">
              Reconnect
            </button>
          )}
          <DeskTest host={d.host} port={d.port} dry={dry} />
          <DeskPeers host={d.host} port={d.port} />
        </div>
        {!dry && rt.desk.status === "connected" && (
          <span className="text-[15px] font-extrabold" style={{ color }}>
            Connected to {d.host}:{d.port}
          </span>
        )}
        {!dry && rt.desk.status !== "connected" && (failed ? (
          <div role="alert" className="flex flex-col gap-1 rounded-2xl bg-coral-bg px-4 py-3 text-[15px] font-extrabold text-coral-text">
            <span className="font-black">
              No dLive answering at {d.host}:{d.port}
              {failed !== "no answer" ? ` (${failed})` : ""}.
            </span>
            <span>
              Check the network cable, this computer's wired address (same range, e.g. 192.168.1.50 / 255.255.255.0) and on the desk Utility → Control → MIDI (MIDI over TCP on, port 51325). Mic changes wait until it connects; StageMics keeps trying{rt.desk.status === "connecting" ? " (trying now…)" : ""}. <b className="font-black">Test connection</b> shows what this computer can reach.
            </span>
          </div>
        ) : (
          <span className="text-[15px] font-extrabold" style={{ color }}>
            Connecting to {d.host}:{d.port}…
          </span>
        ))}
        <div className="flex flex-col gap-1.5 rounded-2xl bg-well p-4 text-[14px] font-extrabold text-muted">
          <span className="text-[13px] font-black tracking-[1px] text-soft">SETTING UP THE dLIVE</span>
          <span>
            <b className="font-black text-soft">Address:</b> the MixRack's IP address. On the Surface: <b className="font-black text-soft">MixRack → Config → Network</b> (factory default 192.168.1.70, mask 255.255.255.0). Not the Surface's own address (its Surface setup Network page, default 192.168.1.71).
          </span>
          <span>
            <b className="font-black text-soft">This computer:</b> a wired connection to the desk network with an address in the same range, e.g. 192.168.1.50, mask 255.255.255.0.
          </span>
          <span>
            <b className="font-black text-soft">MIDI:</b> on the desk, Utility → Control → MIDI: MIDI over TCP, port 51325, and the base MIDI channel set here.
          </span>
          <span className="text-ghost">Cues and buttons only ever touch the mic channels below and the effect sends.</span>
        </div>
      </Card>
      <Card
        title="Desk mics"
        right={
          <button type="button" disabled={busy || dry || rt.desk.status !== "connected"} onClick={() => void detect()} className="inline-flex items-center gap-2 rounded-[14px] bg-chip px-4 py-2.5 text-[15px] font-black disabled:opacity-40">
            <Icon name="sync" size={16} />
            {busy ? "Reading names…" : "Detect from desk"}
          </button>
        }
      >
        <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(330px, 1fr))" }}>
          {show.mics.map((m) => {
            const h = holderOf(show, null, m.n);
            const deskName = rt.channels[`input:${m.channel}`]?.name;
            const live = micLive(show, rt, m.n);
            return (
              <div key={m.n} className="flex items-center gap-2.5 rounded-[14px] bg-raise px-3 py-2.5">
                <span className="inline-flex h-[30px] min-w-[34px] items-center justify-center rounded-[9px] bg-chip text-sm font-black">{m.n}</span>
                <span className="min-w-0 flex-1 truncate text-[15px] font-extrabold">{h?.char.name ?? <span className="text-ghost">nobody</span>}</span>
                <span className="text-xs font-extrabold text-muted">In</span>
                <EditText value={String(m.channel)} onCommit={(v) => void cmd("mics.set", { mics: [{ n: m.n, channel: Number(v) }] })} className="field h-9 w-[58px] px-2 text-center text-sm" ariaLabel={`Desk input for mic ${m.n}`} />
                <span className="w-[70px] truncate text-xs font-extrabold text-muted" title={deskName}>
                  {deskName ?? "—"}
                </span>
                <Dot color={pending[m.n] !== undefined ? "#FFB547" : live === undefined ? "#2A303D" : live ? "#B8F25C" : "#FF6B5E"} />
              </div>
            );
          })}
        </div>
        <AddMic />
      </Card>
      <DeskNamesCard />
    </>
  );
}

interface DeskTestResult {
  host: string;
  port: number;
  reachable: boolean;
  ms: number | null;
  reason: string | null;
  message: string;
  addresses: { address: string; netmask: string; name: string; sameRange: boolean | null }[];
  sameRange: boolean | null;
}

/** "Test connection": opens and closes a TCP connection to the desk address (sends nothing), works in dry run. */
/**
 * Desk channel names after the cast: each mic's channel on the dLive is named after who wears it in the live
 * scene. The desk's own names are saved first and put back with one button after the show.
 */
function DeskNamesCard() {
  const settings = useOp((s) => s.settings)!;
  const rt = useOp((s) => s.runtime)!;
  const on = settings.deskNames;
  const saved = rt.deskNames.saved;
  const dry = settings.desk.mode === "dry";
  async function toggle(v: boolean) {
    if (v) {
      if (await ask("Rename the desk's mic channels after who wears them in the live scene? StageMics saves the desk's own names first, to put back after the show.", { ok: "Rename the channels", danger: false })) void cmd("settings.deskNames", { on: true });
      return;
    }
    if (saved && (await ask(`Put the desk's own names back on ${saved} channel${saved === 1 ? "" : "s"} now?`, { ok: "Put them back", cancel: "Keep the cast names", danger: false }))) void cmd("desk.restoreNames");
    else void cmd("settings.deskNames", { on: false });
  }
  async function restore() {
    if (await ask(`Put the desk's own names back on ${saved} channel${saved === 1 ? "" : "s"}? Renaming after the cast stops.`, { ok: "Put them back", danger: false })) void cmd("desk.restoreNames");
  }
  return (
    <Card title="Desk channel names">
      <label className="flex items-center gap-3 text-[15px] font-extrabold">
        <input type="checkbox" className="size-5 accent-[#B8F25C]" checked={on} onChange={(e) => void toggle(e.target.checked)} />
        Update the desk with the cast's names
      </label>
      <span className="text-sm font-extrabold text-muted">
        Each mic's channel on the dLive shows who wears it in the live scene (8 letters: “Innkeeper” shows as “Innkeepe”), and changes as soon as a mic changes hands. Mutes and levels are never touched.
      </span>
      {on && dry && <div className="rounded-2xl bg-violet-bg px-4 py-3 text-sm font-extrabold text-violet-text">Dry run: nothing is renamed until StageMics is connected to the desk.</div>}
      <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-well px-4 py-3">
        <span className="flex-1 text-[15px] font-extrabold">
          {saved ? `The desk's own names are saved for ${saved} channel${saved === 1 ? "" : "s"}${rt.deskNames.host && rt.deskNames.host !== settings.desk.host ? ` (from the desk at ${rt.deskNames.host})` : ""}.` : "No desk names saved: the desk has its own names."}
        </span>
        <button type="button" disabled={!saved || dry || rt.desk.status !== "connected"} onClick={() => void restore()} className="rounded-[14px] bg-lime px-4 py-2.5 text-[15px] font-black text-ink disabled:opacity-40">
          Restore the desk's names
        </button>
      </div>
    </Card>
  );
}

function DeskTest({ host, port, dry }: { host: string; port: number; dry: boolean }) {
  const [busy, setBusy] = useState(false);
  const [r, setR] = useState<DeskTestResult | null>(null);
  useEffect(() => setR(null), [host, port]);
  const run = async () => {
    setBusy(true);
    try {
      setR(await cmd<DeskTestResult>("desk.test", { host, port }));
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" disabled={busy} onClick={() => void run()} title="Opens a connection to this address and closes it at once. Nothing is sent to the desk." className="h-11 rounded-[14px] bg-chip px-4 text-[15px] font-black disabled:opacity-50">
        {busy ? "Testing…" : "Test connection"}
      </button>
      {r && (
        <div role="status" className={cx("flex w-full flex-col gap-1.5 rounded-2xl px-4 py-3 text-[14px] font-extrabold", r.reachable ? "bg-[#1B2A12] text-lime" : "bg-coral-bg text-coral-text")}>
          <span className="text-[15px] font-black">{r.reachable ? "Reachable: " : "Not reachable: "}{r.message}</span>
          {r.reachable && dry && <span className="text-soft">This only shows that something answers on that port. "dLive desk" above then connects for real.</span>}
          {!r.reachable && r.reason === "refused" && <span>On the desk: Utility → Control → MIDI, turn on MIDI over TCP (port 51325). Check the address is the MixRack's (MixRack → Config → Network), not the Surface's.</span>}
          {!r.reachable && r.reason !== "refused" && <span>Check the cable to the desk network and that this computer has a wired address in the desk's range (e.g. 192.168.1.50, mask 255.255.255.0).</span>}
          <span className="text-soft">
            This computer: {r.addresses.length ? r.addresses.map((a) => `${a.address} / ${a.netmask} (${a.name})${a.sameRange ? " ✓ same range" : ""}`).join(" · ") : "no network address"}
          </span>
          {r.sameRange === false && <span className="font-black text-amber-text">None of this computer's addresses is in the same range as {r.host}: give the wired connection an address like {r.host.split(".").slice(0, 3).join(".")}.50, mask 255.255.255.0.</span>}
        </div>
      )}
    </>
  );
}

/** Add another mic on any desk input (shows the desk's name for it), or drop the last one. */
function AddMic() {
  const show = useOp((s) => s.show)!;
  const rt = useOp((s) => s.runtime)!;
  const [input, setInput] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const ch = Number(input);
  const valid = ch >= 1 && ch <= 128;
  const deskName = valid ? rt.channels[`input:${ch}`]?.name : undefined;
  const usedBy = valid ? show.mics.find((m) => m.channel === ch)?.n : undefined;
  const last = show.mics[show.mics.length - 1];
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-line pt-4">
      <form
        className="flex flex-wrap items-center gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          setErr(null);
          void cmd("mics.add", { channel: ch }).then(() => setInput(""), (x: unknown) => setErr(x instanceof Error ? x.message : String(x)));
        }}
      >
        <span className="text-[15px] font-black">Add mic {show.mics.length + 1} on desk input</span>
        <input value={input} onChange={(e) => setInput(e.target.value.replace(/\D/g, "").slice(0, 3))} inputMode="numeric" placeholder="1–128" aria-label="Desk input for the new mic" className="field h-10 w-[76px] px-2 text-center text-base" />
        {valid && <span className="text-[13px] font-extrabold text-muted">{deskName ? `“${deskName}”` : "name unknown"}{usedBy ? ` · already mic ${usedBy}` : ""}</span>}
        <button type="submit" disabled={!valid} className="inline-flex items-center gap-2 rounded-[14px] bg-lime px-4 py-2 text-[15px] font-black text-ink disabled:opacity-40">
          <Icon name="plus" size={16} stroke={2.6} />
          Add mic
        </button>
      </form>
      <div className="flex-1" />
      {last && show.mics.length > 1 && (
        <button
          type="button"
          onClick={() => void ask(`Remove mic ${last.n} (desk input ${last.channel})? Anyone on mic ${last.n} loses it.`, { ok: "Remove mic" }).then((y) => y && cmd("mics.remove", { mic: last.n }).catch((x: unknown) => setErr(x instanceof Error ? x.message : String(x))))}
          className="inline-flex items-center gap-2 rounded-[14px] border-2 border-line2 px-4 py-2 text-[15px] font-black text-soft"
        >
          <Icon name="trash" size={16} />
          Remove mic {last.n}
        </button>
      )}
      {err && <span className="w-full text-sm font-black text-coral-text">{err}</span>}
    </div>
  );
}

// ---------------------------------------------------------------- backstage sync

function parseFirebaseConfig(text: string) {
  const pick = (k: string) => text.match(new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`))?.[1]?.trim();
  return { apiKey: pick("apiKey"), projectId: pick("projectId"), databaseURL: pick("databaseURL") };
}

export function BackstagePage() {
  const settings = useOp((s) => s.settings)!;
  const rt = useOp((s) => s.runtime)!;
  const c = settings.sync.cloud;
  const [paste, setPaste] = useState("");
  const setCloud = (patch: Record<string, string>) => void cmd("settings.sync", { cloud: patch });
  return (
    <>
      <h1 className="text-[40px] leading-[1.1] font-black">Backstage</h1>
      <div className="grid gap-5" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(380px, 1fr))" }}>
        <Card title="Mic check QR code">
          <BackstageQr />
        </Card>
        <Card title="Cloud (Firebase)" right={<span className="text-sm font-extrabold text-muted">{rt.cloud.status}</span>}>
          <p className="text-sm font-extrabold text-muted">For when the Wi-Fi is down: phones on mobile data use the hosted backstage page, and the database carries the changes. See docs/SOUND_APP.md to set up the Firebase project.</p>
          <textarea className="field h-24 py-2 text-sm" placeholder="Paste the Firebase web config (const firebaseConfig = {…})" value={paste} onChange={(e) => setPaste(e.target.value)} />
          <button
            type="button"
            disabled={!paste.trim()}
            onClick={() => {
              const p = parseFirebaseConfig(paste);
              if (!p.apiKey || !p.projectId) return toast("That does not look like a Firebase config (needs apiKey and projectId)", true);
              setCloud({ apiKey: p.apiKey, projectId: p.projectId, databaseURL: p.databaseURL ?? "" });
              setPaste("");
            }}
            className="self-start rounded-[14px] bg-chip px-4 py-2.5 text-[15px] font-black disabled:opacity-40"
          >
            Use these keys
          </button>
          <Field label="Project" value={c.projectId} onCommit={(v) => setCloud({ projectId: v })} />
          <Field label="Database URL" value={c.databaseURL} onCommit={(v) => setCloud({ databaseURL: v })} placeholder="https://<project>-default-rtdb.firebaseio.com" />
          <Field label="Hosted page" value={c.hostedUrl} onCommit={(v) => setCloud({ hostedUrl: v })} placeholder="https://<project>.web.app/backstage.html (after deploying)" />
          <Field label="Emulator host" value={c.emulatorHost} onCommit={(v) => setCloud({ emulatorHost: v })} placeholder="empty = the real Firebase; 127.0.0.1 = local emulators" />
          <div className="flex flex-wrap items-center gap-3 text-sm font-extrabold text-muted">
            <span>Join key: {c.joinKey ? `${c.joinKey.slice(0, 4)}…` : "made when cloud sync is switched on"}</span>
            {c.joinKey && (
              <button type="button" onClick={() => void ask("Make a new join key? Phones with the old QR code lose access.", { ok: "New key" }).then((y) => y && cmd("settings.sync", { newJoinKey: true }))} className="rounded-xl bg-chip px-3 py-1.5 text-soft">
                New key
              </button>
            )}
          </div>
        </Card>
        <MicChartCard />
        <BackstageNotesCard />
        <GreenroomCard />
      </div>
    </>
  );
}

interface MicChartStatus {
  mics: { mic: number; input: number; label: string }[];
  ready: boolean;
  project: string | null;
  emulator: string | null;
  url: string | null;
  open: string | null;
  computer: string;
  signedIn: boolean;
  pushedAt: number | null;
  pulledAt: number | null;
}
interface PullPreview {
  changes: string[];
  actors: string[];
  skipped: string[];
  invalid: string[];
  edited: { at: number; by: string } | null;
  sig: string;
}

/** The green room TV: its link and how it looks (the stage manager has the same panel on the mic chart page). */
/** The backstage notes page (/backstageNote): every scene with the crew's note, for phones and tablets. */
function BackstageNotesCard() {
  const links = useOp((s) => s.links);
  const show = useOp((s) => s.show);
  const url = links?.notes ?? null;
  const noLan = links?.ip === "localhost";
  const n = show?.scenes.filter((x) => !x.removed && x.note?.trim()).length ?? 0;
  return (
    <Card title="Backstage notes">
      <p className="text-sm font-extrabold text-muted">A page for the crew on the show network: every scene in running order with who is on which mic and a note for that scene (quick changes, packs to collect, batteries). Anyone with the page can write a note; it is kept in the show and appears on every open copy at once. The live scene is green. Notes can also be written in Build. {n ? `${n} scene${n === 1 ? " has" : "s have"} a note.` : ""}</p>
      {url && !noLan ? (
        <div className="flex flex-col items-center gap-3">
          <img src={`/api/qr?text=${encodeURIComponent(url)}`} alt="QR code for the backstage notes page" width={200} height={200} className="rounded-2xl bg-white" style={{ width: 200, height: 200 }} />
          <a href={url} target="_blank" rel="noreferrer" className="max-w-full text-center text-sm font-extrabold break-all text-lime">
            {url}
          </a>
        </div>
      ) : (
        <p className="text-sm font-extrabold text-amber">This computer is not on a network yet; the page is at /backstageNote on its address once it is.</p>
      )}
    </Card>
  );
}

function GreenroomCard() {
  const show = useOp((s) => s.show);
  const rt = useOp((s) => s.runtime);
  const settings = useOp((s) => s.settings)!;
  const links = useOp((s) => s.links);
  const view = useMemo(() => (show && rt ? backstageView(show, rt, settings.greenroom) : null), [show, rt, settings.greenroom]);
  const link = links?.local ? links.local.replace(/\/backstage$/, "/greenroom") : null;
  return (
    <Card title="Green room display">
      <p className="text-sm font-extrabold text-muted">For a TV in the green room: the scene on stage and the next one, with who is in them, updating live. Open the link in the TV's browser (double-click for full screen). The stage manager can change the look from the mic chart page on the show network.</p>
      <GreenroomControls view={view} set={(patch) => cmd("greenroom.set", patch)} link={link} />
    </Card>
  );
}

/**
 * The mic chart: the hosted page where the team plans who wears which pack, scene by scene. Push sends the show,
 * Pull brings the packs back (after showing what changes). Neither runs during a show (docs/APP.md, Mic chart).
 */
function MicChartCard() {
  const settings = useOp((s) => s.settings)!;
  const rt = useOp((s) => s.runtime)!;
  const showId = useOp((s) => s.show?.showId);
  const links = useOp((s) => s.links);
  // StageMics serves the page itself too (http.ts: /micchart), for people on the show network.
  const lanChart = links?.local && links.ip !== "localhost" ? links.local.replace(/\/backstage$/, "/micchart") : null;
  const [st, setSt] = useState<MicChartStatus | null>(null);
  const [busy, setBusy] = useState<"push" | "pull" | null>(null);
  const [preview, setPreview] = useState<PullPreview | null>(null);
  const mc = settings.micchart;
  const c = settings.sync.cloud;
  useEffect(() => {
    void cmd<MicChartStatus>("micchart.status", {}, { quiet: true }).then(setSt).catch(() => setSt(null));
  }, [mc.hostedUrl, mc.computerName, mc.pushed?.at, mc.pulled?.at, mc.uid, c.apiKey, c.projectId, c.databaseURL, c.emulatorHost, showId]);
  const during = rt.activeSceneId ? "A scene is live: push and pull wait until it ends." : rt.rec.state === "recording" ? "Recording: push and pull wait until it stops." : null;
  const off = !st?.ready || !!during || !!busy;
  const when = (at: number | null) => (at ? new Date(at).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "never");

  const push = async () => {
    setBusy("push");
    setPreview(null);
    try {
      const dry = await cmd<{ unpulledEdits: { at: number; by: string } | null; scenes: number; assigned: number }>("micchart.push", { dryRun: true }, { quiet: true });
      let overwrite = false;
      if (dry.unpulledEdits) {
        overwrite = await ask(`The chart has changes by ${dry.unpulledEdits.by} (${when(dry.unpulledEdits.at)}) that StageMics has not pulled. Pushing replaces them with what StageMics has now. Pull first instead, unless you mean to throw them away.`, { ok: "Replace them" });
        if (!overwrite) return;
      }
      const r = await cmd<{ scenes: number; assigned: number }>("micchart.push", { overwrite }, { quiet: true });
      toast(`Pushed ${r.scenes} scenes and ${r.assigned} packs to the mic chart`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(null);
    }
  };
  const look = async () => {
    setBusy("pull");
    try {
      const p = await cmd<PullPreview>("micchart.pull", { dryRun: true }, { quiet: true });
      if (!p.changes.length && !p.actors.length) {
        setPreview(null);
        toast("StageMics already has the chart's packs");
      } else setPreview(p);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(null);
    }
  };
  const apply = async () => {
    if (!preview) return;
    const n = preview.changes.length;
    const yes = await ask(`Pull the mic chart into StageMics? ${n} pack change${n === 1 ? "" : "s"} in scenes$${preview.actors.length ? `, ${preview.actors.length} actor name${preview.actors.length === 1 ? "" : "s"}` : ""}. Scenes that change need their backstage mic check again. Nothing is sent to the desk.`, { ok: "Pull", danger: false });
    if (!yes) return;
    setBusy("pull");
    try {
      await cmd("micchart.pull", { sig: preview.sig }, { quiet: true });
      toast(`Pulled the mic chart: ${n} change${n === 1 ? "" : "s"}`);
      setPreview(null);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card title="Mic chart" right={<span className="text-sm font-extrabold text-muted">{st?.project ? `${st.project}${st.emulator ? " · emulator" : ""}` : "no Firebase project"}</span>}>
      <p className="text-sm font-extrabold text-muted">The hosted page where approved people plan which pack each character wears in each scene, and spot packs worn twice or handed over with no time. Push sends this show there; Pull brings the packs back. Neither runs during a show. Uses the Firebase project of the Cloud card.</p>
      {st?.url ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-extrabold text-muted">Page</span>
          <span className="rounded-xl bg-well px-3 py-2 text-sm font-extrabold break-all text-soft select-all">{st.url}</span>
          <a
            href={st.open ?? st.url}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (!inDesktopApp) return;
              e.preventDefault();
              void cmd("micchart.open").catch((err: unknown) => toast(err instanceof Error ? err.message : String(err), true));
            }}
            className="self-start text-[15px] font-black text-lime"
          >
            Open the mic chart ↗
          </a>
          {lanChart && (
            <>
              <span className="mt-2 text-[13px] font-extrabold text-muted">On the show network (iPad, laptop): same chart, and the live scene shows in green</span>
              <span className="rounded-xl bg-well px-3 py-2 text-sm font-extrabold break-all text-soft select-all">{lanChart}</span>
            </>
          )}
        </div>
      ) : (
        <span className="text-sm font-extrabold text-amber">Paste the Firebase web config in the Cloud card first.</span>
      )}
      {st && st.mics.length > 0 && (
        <details className="text-sm font-extrabold">
          <summary className="cursor-pointer text-muted">The chart's “Mic N” is this show's mic N: {st.mics.filter((m) => m.mic <= 12).every((m) => /^dram/i.test(m.label.replace(/\s+/g, "")) && Number(/\d+/.exec(m.label)?.[0]) === m.mic) ? "Drama 1–12 match" : "check it matches the desk's Drama packs"}</summary>
          <ul className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-0.5 text-soft">
            {st.mics.map((m) => (
              <li key={m.mic}>
                Mic {m.mic} → {m.label}
              </li>
            ))}
          </ul>
          <span className="mt-1 block text-muted">Fix it in Settings → Desk & mics (desk names show once the desk has answered).</span>
        </details>
      )}
      <div className="grid grid-cols-2 gap-2 text-sm font-extrabold">
        <span className="text-muted">Last push</span>
        <span>{when(st?.pushedAt ?? null)}</span>
        <span className="text-muted">Last pull</span>
        <span>{when(st?.pulledAt ?? null)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        <button type="button" disabled={off} onClick={() => void push()} className="rounded-[14px] bg-lime px-4 py-2.5 text-[15px] font-black text-ink disabled:opacity-40">
          {busy === "push" ? "Pushing…" : "Push"}
        </button>
        <button type="button" disabled={off} onClick={() => void look()} className="rounded-[14px] bg-chip px-4 py-2.5 text-[15px] font-black disabled:opacity-40">
          {busy === "pull" ? "Looking…" : "Pull…"}
        </button>
        {during && <span className="text-sm font-extrabold text-amber">{during}</span>}
      </div>
      {preview && (
        <div className="flex flex-col gap-2 rounded-2xl border-2 border-line2 bg-well p-3">
          <span className="text-[15px] font-black">
            Pulling would change {preview.changes.length} pack{preview.changes.length === 1 ? "" : "s"}
            {preview.edited ? <span className="text-muted"> · last edit {preview.edited.by}, {when(preview.edited.at)}</span> : null}
          </span>
          <ul className="scroll-thin flex max-h-[220px] flex-col gap-0.5 overflow-y-auto text-[13px] font-extrabold text-soft">
            {preview.changes.map((t) => (
              <li key={t}>{t}</li>
            ))}
            {preview.actors.map((t) => (
              <li key={t} className="text-muted">
                {t}
              </li>
            ))}
            {[...preview.invalid, ...preview.skipped].map((t) => (
              <li key={t} className="text-amber">
                Left alone: {t}
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <button type="button" disabled={!!busy || !!during} onClick={() => void apply()} className="rounded-xl bg-lime px-3.5 py-2 text-sm font-black text-ink disabled:opacity-40">
              Pull these changes
            </button>
            <button type="button" onClick={() => setPreview(null)} className="rounded-xl bg-chip px-3.5 py-2 text-sm font-black">
              Cancel
            </button>
          </div>
        </div>
      )}
      <Field label="This computer's name (what the admin approves)" value={mc.computerName} onCommit={(v) => void cmd("settings.micchart", { computerName: v })} placeholder={st?.computer ?? ""} />
      <Field label="Hosted page (optional)" value={mc.hostedUrl} onCommit={(v) => void cmd("settings.micchart", { hostedUrl: v })} placeholder={c.projectId ? `https://${c.projectId}.web.app/micchart.html` : "https://<project>.web.app/micchart.html"} />
    </Card>
  );
}

function Field({ label, value, onCommit, placeholder }: { label: string; value: string; onCommit: (v: string) => void; placeholder?: string }) {
  return (
    <label className="flex flex-col gap-1.5 text-[13px] font-extrabold text-muted">
      {label}
      <EditText value={value} onCommit={onCommit} placeholder={placeholder} className="field text-sm" ariaLabel={label} maxLength={300} />
    </label>
  );
}

// ---------------------------------------------------------------- settings

export function GeneralPage({ onImport }: { onImport: () => void }) {
  const show = useOp((s) => s.show)!;
  const settings = useOp((s) => s.settings)!;
  const log = useOp((s) => s.log);
  const appVersion = useOp((s) => s.runtime?.appVersion);
  return (
    <>
      <h1 className="text-[40px] leading-[1.1] font-black">General</h1>
      <div className="grid gap-5" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(380px, 1fr))" }}>
        <Card title="Show">
          <Field label="Name" value={show.name} onCommit={(v) => v && void cmd("show.rename", { name: v })} />
          <span className="text-sm font-extrabold text-muted">{show.source ? `Scenes from “${show.source.showName}” (${show.source.via}), ${new Date(show.source.importedAt).toLocaleString()}` : "Demo scenes: import the real ones from LiveStage."}</span>
          <button type="button" onClick={onImport} className="self-start rounded-[14px] bg-lime px-4 py-2.5 text-[15px] font-black text-ink">
            Import scenes from LiveStage
          </button>
        </Card>
        <ShowPresetsCard />
        <ShowFileCard />
        <CastPhotosCard />
        <AgentCard />
        <Card title="This computer">
          <label className="flex items-center gap-3 text-[15px] font-extrabold">
            <input type="checkbox" className="size-5 accent-[#B8F25C]" checked={settings.allowRemoteOperator} onChange={(e) => void cmd("settings.remote", { allow: e.target.checked })} />
            Allow the operator screen from other computers on the network
          </label>
          <span className="text-sm font-extrabold text-muted">Off: only this computer can run the mics. The backstage page always works from phones.</span>
        </Card>
        <Card title="Mic levels">
          <label className="flex items-center gap-3 text-[15px] font-extrabold">
            <input type="checkbox" className="size-5 accent-[#B8F25C]" checked={settings.recallLevels} onChange={(e) => void cmd("settings.levels", { recall: e.target.checked })} />
            Recall saved mic levels when a scene goes live
          </label>
          <span className="text-sm font-extrabold text-muted">Save levels on a scene in Show mode. When it goes live, each person's fader is set to their saved level plus tonight's trim (how far you moved them in their last scene). Later cues leave the faders alone; music channels are LiveStage's.</span>
        </Card>
        <ShowNetworkCard />
        <NetworkCard />
        <ShaderCard />
        <Card title="App">
          <span className="text-[15px] font-extrabold">LiveStage Mics {appVersion}</span>
          <button type="button" onClick={() => window.dispatchEvent(new Event("mics:updates"))} className="self-start rounded-[14px] bg-chip px-4 py-2.5 text-[15px] font-black">
            Check for updates…
          </button>
        </Card>
      </div>
      <Card title="Log">
        <div className="scroll-thin max-h-[320px] overflow-y-auto rounded-2xl bg-well p-3 font-mono text-xs leading-5 text-dim">
          {[...log].reverse().map((l, i) => (
            <div key={i}>
              <span className="text-ghost">{fmtTime(l.at)}</span> {l.msg}
            </div>
          ))}
        </div>
      </Card>
    </>
  );
}

/**
 * Cast photos from a phone: a QR code for /photos with its key. Whoever has the link can set characters'
 * photos (nothing else) from the show network; switch it off, or make a new link so the old one stops working.
 */
function CastPhotosCard() {
  const show = useOp((s) => s.show)!;
  const settings = useOp((s) => s.settings)!;
  const links = useOp((s) => s.links);
  const on = settings.photos.enabled;
  const url = links?.photos ?? null;
  const done = show.characters.filter((c) => c.photo).length;
  const noLan = links?.ip === "localhost";
  async function newLink() {
    if (await ask("Make a new link? Phones with the old QR code stop working until they scan the new one.", { ok: "New link" })) void cmd("settings.photos", { newKey: true });
  }
  return (
    <Card title="Cast photos">
      <span className="text-sm font-extrabold text-muted">
        Photograph the cast on a phone: scan the code, pick someone, take their photo. It becomes their character's photo here. {done} of {show.characters.length} have one.
      </span>
      <label className="flex items-center gap-3 text-[15px] font-extrabold">
        <input type="checkbox" className="size-5 accent-[#B8F25C]" checked={on} onChange={(e) => void cmd("settings.photos", { enabled: e.target.checked })} />
        Take cast photos from phones on the network
      </label>
      {on && url && (
        <div className="flex flex-col items-center gap-3">
          <img src={`/api/qr?text=${encodeURIComponent(url)}`} alt="QR code for the cast photos page" width={220} height={220} className="rounded-2xl bg-white" style={{ width: 220, height: 220 }} />
          <a href={url} target="_blank" rel="noreferrer" className="max-w-full text-center text-sm font-extrabold break-all text-lime">
            {url.split("#")[0]}
          </a>
        </div>
      )}
      {on && noLan && <div className="rounded-2xl bg-amber-bg p-3 text-sm font-extrabold text-amber-text">This computer is on no network a phone can reach.</div>}
      {on && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => void newLink()} className="rounded-[14px] bg-chip px-4 py-2 text-[14px] font-black">
            New link
          </button>
          <span className="text-[13px] font-extrabold text-ghost">The link can only set photos. Same Wi-Fi as this computer.</span>
        </div>
      )}
    </Card>
  );
}

/** The OSC commands other show computers can send, for the reference table (shared/soundProtocol.ts). */
const OSC_COMMANDS: [string, string, string][] = [
  ["/sound/scene/activate", "\"scene\"", "Go to a scene and apply its first cue (scene id, number like 7 or 2.1, or name)"],
  ["/sound/scene/select", "\"scene\"", "Show a scene on this screen without changing any mic"],
  ["/sound/cue/go", "\"scene\" cue", "Apply that cue (1-based number) of the scene"],
  ["/sound/cue/next", "", "Next cue of the active scene"],
  ["/sound/scene/end", "", "Mute the active scene's mics"],
  ["/sound/mic", "\"who\" 1|0", "One mic live (1) or muted (0): mic number or character name"],
  ["/sound/fx", "\"who\" \"preset\" [\"amount\"]", "Voice effect on a mic (\"none\" clears); amount light | medium | full"],
  ["/sound/restore", "", "Put the mics back to the active cue"],
  ["/sound/panic", "", "MUTE ALL"],
  ["/sound/ping", "1", "Answers /sound/hello to the sender (and sends it mic and cue changes after)"],
];

function NetworkCard() {
  const settings = useOp((s) => s.settings)!;
  const rt = useOp((s) => s.runtime)!;
  const [refOpen, setRefOpen] = useState(false);
  const net = settings.network;
  const osc = rt.osc;
  const color = osc.status === "listening" ? "#B8F25C" : osc.status === "error" ? "#FF6B5E" : "#5A6273";
  const ls = rt.livestage;
  return (
    <Card title="Network control">
      <ThisComputer ports={["osc", "http", "stagenet"]} />
      <span className="text-sm font-extrabold text-muted">LiveStage (or a lighting console, Companion, QLab…) can trigger scenes, cues and mics here with OSC messages over the network.</span>
      <label className="flex items-center gap-3 text-[15px] font-extrabold">
        <input type="checkbox" className="size-5 accent-[#B8F25C]" checked={net.oscEnabled} onChange={(e) => void cmd("settings.network", { oscEnabled: e.target.checked })} />
        Accept network commands (OSC)
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[15px] font-extrabold">UDP port</span>
        <EditText value={String(net.oscPort)} onCommit={(v) => void cmd("settings.network", { oscPort: Number(v) })} className="field h-10 w-[90px] px-2 text-center text-base" ariaLabel="OSC port" />
        <span className="inline-flex items-center gap-2 text-[15px] font-black" style={{ color }}>
          <Dot color={color} />
          {osc.status === "listening" ? `Listening on ${osc.port}` : osc.status === "error" ? osc.error : "Off"}
        </span>
      </div>
      {osc.status === "listening" && (
        <div className="flex flex-col gap-1 rounded-2xl bg-well p-3">
          <span className="text-[13px] font-black text-muted">In LiveStage: Settings → StageMics, pick this computer from the list (or type one of these)</span>
          {rt.lan.length ? (
            rt.lan.map((l) => (
              <span key={l.address} className="font-mono text-[15px] font-bold text-soft">
                {l.address}:{osc.port} <span className="text-ghost">({l.name})</span>
              </span>
            ))
          ) : (
            <span className="font-mono text-[15px] font-bold text-soft">127.0.0.1:{osc.port} <span className="text-ghost">(this computer only: no network found)</span></span>
          )}
        </div>
      )}
      <span className="text-sm font-extrabold text-muted">
        {ls.lastAt ? `Last command: ${ls.lastCommand} from ${ls.from}, ${fmtTime(ls.lastAt)}` : "No command received yet."}
      </span>
      <button type="button" onClick={() => setRefOpen((v) => !v)} className="self-start rounded-[14px] bg-chip px-4 py-2 text-[14px] font-black">
        {refOpen ? "Hide the commands" : "Show the commands"}
      </button>
      {refOpen && (
        <div className="overflow-x-auto rounded-2xl bg-well p-3">
          <table className="w-full text-left text-[13px]">
            <tbody>
              {OSC_COMMANDS.map(([a, args, what]) => (
                <tr key={a} className="align-top">
                  <td className="py-1 pr-3 font-mono font-bold whitespace-nowrap text-soft">{a}</td>
                  <td className="py-1 pr-3 font-mono whitespace-nowrap text-dim">{args}</td>
                  <td className="py-1 font-bold text-muted">{what}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-2 text-[12px] font-bold text-ghost">Text arguments are OSC strings, numbers int32. Commands set a state (never toggle), so sending one twice is safe.</div>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- Shader's video recorder

const SHADER_STATE: Record<string, string> = { waiting: "waiting", saved: "saved", duplicate: "saved", skipped: "not sent", rejected: "refused" };
const SHADER_TYPE: Record<string, string> = { "scene.enter": "Start", "scene.exit": "End", marker: "Marker" };

function ShaderCard() {
  const settings = useOp((s) => s.settings)!;
  const sh = useOp((s) => s.runtime!.shader);
  const c = settings.shader;
  const [showKey, setShowKey] = useState(false);
  const color = !c.enabled ? "#5A6273" : sh.state === "connected" ? (sh.recording ? "#B8F25C" : "#FFB547") : sh.state === "connecting" ? "#FFB547" : "#FF6B5E";
  const line = !c.enabled
    ? "Off"
    : sh.state === "connected"
      ? `${sh.app ?? "Shader"}${sh.version ? ` ${sh.version}` : ""} · ${sh.recording ? `recording “${sh.take?.name ?? "a take"}”` : "not recording"}`
      : sh.state === "connecting"
        ? "Connecting…"
        : (sh.error ?? "Not answering");
  return (
    <Card title="Shader video recorder" right={<span className="inline-flex items-center gap-2 text-[13px] font-black" style={{ color }}><Dot color={color} />{c.enabled ? sh.state : "off"}</span>}>
      <span className="text-sm font-extrabold text-muted">Every scene start and end (and every Mark) becomes a marker in Shader's camera recording, at the moment it happened. Markers wait on this computer until Shader has saved them.</span>
      <ThisComputer ports={["http", "stagenet"]} />
      <ShaderPair />
      <label className="flex items-center gap-3 text-[15px] font-extrabold">
        <input type="checkbox" className="size-5 accent-[#B8F25C]" checked={c.enabled} onChange={(e) => void cmd("settings.shader", { enabled: e.target.checked })} />
        Send scene markers to Shader
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[15px] font-extrabold">Computer</span>
        <EditText value={c.host} onCommit={(v) => v && void cmd("settings.shader", { host: v })} className="field h-10 w-[170px] px-2 text-base" ariaLabel="Shader computer" placeholder="127.0.0.1" />
        <span className="text-[15px] font-extrabold">Port</span>
        <EditText value={String(c.port)} onCommit={(v) => void cmd("settings.shader", { port: Number(v) })} className="field h-10 w-[90px] px-2 text-center text-base" ariaLabel="Shader port" />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[15px] font-extrabold">Pairing key</span>
        {showKey ? (
          <EditText value="" onCommit={(v) => { if (v.trim()) void cmd("settings.shader", { key: v }); setShowKey(false); }} className="field h-10 min-w-0 flex-1 px-2 font-mono text-sm" ariaLabel="Pairing key" placeholder="paste the key Shader shows" maxLength={500} />
        ) : (
          <button type="button" onClick={() => setShowKey(true)} className="rounded-[14px] bg-chip px-4 py-2 text-[14px] font-black">
            {c.key ? "Change the key" : "Paste the key"}
          </button>
        )}
      </div>
      <span className="inline-flex items-center gap-2 text-[15px] font-black" style={{ color }}>
        <Dot color={color} />
        {line}
      </span>
      {c.enabled && (
        <span className="text-sm font-extrabold text-muted">
          {sh.pending ? `${sh.pending} marker${sh.pending === 1 ? "" : "s"} waiting for Shader. ` : ""}
          {sh.clock ? `Clock: ${sh.clock.rttMs} ms round trip, ±${sh.clock.uncertaintyMs} ms${sh.clock.skewMs !== null && Math.abs(sh.clock.skewMs) >= 1000 ? `; the two computers' clocks differ by ${(sh.clock.skewMs / 1000).toFixed(1)} s (corrected)` : ""}.` : sh.state === "connected" ? "Shader did not answer the clock check: markers use this computer's time." : ""}
        </span>
      )}
      {c.enabled && (
        <div className="flex flex-wrap gap-2">
          {sh.state === "connected" && !sh.recording && sh.canRecord !== false && (
            <button type="button" onClick={openShaderStart} title={sh.canRecord === null ? "Shader decides whether this StageMics may start recordings" : undefined} className="rounded-[14px] bg-coral px-4 py-2 text-[14px] font-black text-ink">
              Start recording…
            </button>
          )}
          <button type="button" onClick={() => void cmd("shader.mark", { label: "Test from StageMics" }).then((r: any) => r && toast(r.queued ? "Test marker sent to Shader" : `Not sent: ${r.reason}`, !r.queued)).catch(() => {})} className="rounded-[14px] bg-chip px-4 py-2 text-[14px] font-black">
            Send a test marker
          </button>
          {sh.state === "error" && (
            <button type="button" onClick={() => void cmd("shader.retry")} className="rounded-[14px] bg-chip px-4 py-2 text-[14px] font-black">
              Try now
            </button>
          )}
        </div>
      )}
      {sh.recent.length > 0 && (
        <div className="scroll-thin flex max-h-[220px] flex-col gap-1 overflow-y-auto rounded-2xl bg-well p-3">
          {sh.recent.map((e) => (
            <div key={e.id} className="flex items-baseline gap-2 text-[13px]" title={e.error}>
              <span className="w-[62px] shrink-0 font-mono text-ghost">{fmtTime(e.at)}</span>
              <span className="w-[52px] shrink-0 font-black text-dim">{SHADER_TYPE[e.type]}</span>
              <span className="min-w-0 flex-1 truncate font-bold text-soft">{e.label}</span>
              <span className={cx("shrink-0 font-black", e.state === "saved" || e.state === "duplicate" ? "text-lime" : e.state === "waiting" ? "text-amber" : "text-coral")}>{SHADER_STATE[e.state]}</span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- show files

interface ShowSummary {
  name: string;
  from: string;
  scenes: number;
  cues: number;
  characters: number;
  presets: number;
  mics: number;
  photos: number;
  desk: { host: string; port: number; baseChannel: number } | null;
}

async function postShow(body: { json: string; dryRun?: boolean; desk?: boolean }) {
  const r = await fetch("/api/show/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json()) as { ok: boolean; result?: ShowSummary & { backup?: string }; error?: string };
  if (!j.ok) throw new Error(j.error ?? "That show could not be opened");
  return j.result!;
}

interface ShowPresetInfo {
  id: string;
  name: string;
  at: number;
  showName: string;
  scenes: number;
  characters: number;
}

/** Named versions of the whole show kept in the app (data folder), recalled exactly as they were saved. */
function ShowPresetsCard() {
  const show = useOp((s) => s.show)!;
  const rt = useOp((s) => s.runtime)!;
  const [list, setList] = useState<ShowPresetInfo[] | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const blocked = rt.rec.state === "recording" ? "Stop the recording first" : rt.activeSceneId ? "End the live scene first" : null;
  const load = () => void cmd<ShowPresetInfo[]>("showpreset.list").then(setList, () => setList([]));
  useEffect(load, []);
  const when = (at: number) => new Date(at).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  const save = async () => {
    setBusy(true);
    try {
      const r = await cmd<ShowPresetInfo>("showpreset.save", { name: name.trim() });
      setName("");
      toast(`Saved “${r.name}”`);
      load();
    } catch {
      /* toast already shown */
    } finally {
      setBusy(false);
    }
  };
  const recall = async (p: ShowPresetInfo) => {
    if (!(await ask(`Recall “${p.name}” (${p.scenes} scenes, ${p.characters} characters, saved ${when(p.at)})? It replaces “${show.name}” as it is now: casts, mics per scene, cues, levels and characters. The current show is kept as a backup. Nothing is sent to the desk.`, { ok: "Recall this preset" }))) return;
    setBusy(true);
    try {
      await cmd("showpreset.recall", { id: p.id });
      toast(`Recalled “${p.name}”`);
    } catch {
      /* toast already shown */
    } finally {
      setBusy(false);
    }
  };
  const remove = async (p: ShowPresetInfo) => {
    if (!(await ask(`Delete the show preset “${p.name}”? The show itself is not changed.`, { ok: "Delete preset" }))) return;
    try {
      await cmd("showpreset.remove", { id: p.id });
      load();
    } catch {
      /* toast already shown */
    }
  };

  return (
    <Card title="Show presets">
      <span className="text-sm font-extrabold text-muted">Save the show as it is now (who is in each scene and on which mic, cues, levels, characters and photos) and recall it later exactly as it was, for example before backstage swaps mics around in a rehearsal. Kept on this computer.</span>
      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder={`${show.name} · ${when(Date.now())}`} aria-label="Preset name" className="min-w-0 flex-[1_1_240px] rounded-[14px] bg-well px-4 py-2.5 text-[15px] font-extrabold outline-none placeholder:text-ghost focus:ring-2 focus:ring-lime" />
        <button type="submit" disabled={busy} className="rounded-[14px] bg-lime px-4 py-2.5 text-[15px] font-black text-ink disabled:opacity-50">
          Save current show
        </button>
      </form>
      {list && list.length > 0 && (
        <ul className="flex flex-col gap-1.5" aria-label="Saved show presets">
          {list.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-3 rounded-2xl bg-well px-3.5 py-2.5">
              <span className="flex min-w-0 flex-[1_1_200px] flex-col">
                <span className="truncate text-[15px] font-black">{p.name}</span>
                <span className="text-[12px] font-extrabold text-muted">
                  {when(p.at)} · {p.scenes} scenes · {p.characters} characters{p.showName !== show.name ? ` · ${p.showName}` : ""}
                </span>
              </span>
              <button type="button" disabled={busy || !!blocked} title={blocked ?? undefined} onClick={() => void recall(p)} className="rounded-[12px] bg-chip px-3 py-1.5 text-[13px] font-black disabled:opacity-50">
                Recall
              </button>
              <button type="button" aria-label={`Delete ${p.name}`} onClick={() => void remove(p)} className="inline-flex size-8 items-center justify-center rounded-full text-ghost hover:bg-chip hover:text-text">
                <Icon name="trash" size={16} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {list && !list.length && <span className="text-sm font-extrabold text-ghost">No presets saved yet.</span>}
      {blocked && list && list.length > 0 && <span className="text-sm font-extrabold text-amber">{blocked} to recall a preset.</span>}
    </Card>
  );
}

function ShowFileCard() {
  const show = useOp((s) => s.show)!;
  const rt = useOp((s) => s.runtime)!;
  const desk = useOp((s) => s.settings)!.desk;
  const file = useRef<HTMLInputElement>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const blocked = rt.rec.state === "recording" ? "Stop the recording first" : rt.activeSceneId ? "End the live scene first" : null;

  const save = async () => {
    setBusy(true);
    try {
      const r = await cmd<{ path: string }>("show.export");
      setSaved(r.path);
      toast("Show file saved");
    } catch {
      /* toast already shown */
    } finally {
      setBusy(false);
    }
  };

  const open = async (f: File) => {
    setBusy(true);
    try {
      const json = await f.text();
      const s = await postShow({ json, dryRun: true });
      const what = `${s.scenes} scenes, ${s.cues} cues, ${s.characters} characters${s.photos ? ` (${s.photos} with photos)` : ""}, ${s.presets} effect presets, ${s.mics} mics`;
      if (!(await ask(`Open “${s.name}” (${what}) in place of “${show.name}”? The current show is kept as a backup. Nothing is sent to the desk.`, { ok: "Open this show" }))) return;
      let useDesk = false;
      if (s.desk && (s.desk.host !== desk.host || s.desk.port !== desk.port || s.desk.baseChannel !== desk.baseChannel)) {
        useDesk = await ask(`The file was made with the desk at ${s.desk.host}:${s.desk.port} (MIDI channel ${s.desk.baseChannel}); this computer uses ${desk.host}:${desk.port} (channel ${desk.baseChannel}). Use the file's desk address too? StageMics then goes to dry run until you connect.`, { ok: "Use the file's address", danger: false });
      }
      await postShow({ json, desk: useDesk });
      toast(`Opened “${s.name}”`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(false);
      if (file.current) file.current.value = "";
    }
  };

  return (
    <Card title="Show file">
      <span className="text-sm font-extrabold text-muted">The whole show in one file: characters with their photos, scenes with cast, mic changes and cues, effect presets, and the mic → desk input and Dante table. Open it on another computer to carry on there.</span>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => void save()} className="rounded-[14px] bg-lime px-4 py-2.5 text-[15px] font-black text-ink disabled:opacity-50">
          Export show file
        </button>
        <button type="button" disabled={busy || !!blocked} title={blocked ?? undefined} onClick={() => file.current?.click()} className="rounded-[14px] bg-chip px-4 py-2.5 text-[15px] font-black disabled:opacity-50">
          Open a show file…
        </button>
        <input ref={file} type="file" accept=".json,application/json" className="hidden" onChange={(e) => e.target.files?.[0] && void open(e.target.files[0])} />
      </div>
      {blocked && <span className="text-sm font-extrabold text-amber">{blocked} to open another show.</span>}
      {saved && (
        <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-well p-3">
          <span className="min-w-0 flex-1 font-mono text-[13px] break-all text-soft">{saved}</span>
          <button type="button" onClick={() => void cmd("show.reveal")} className="rounded-[12px] bg-chip px-3 py-1.5 text-[13px] font-black">
            Show in Finder
          </button>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- agents (MCP)

function agentMessage(url: string) {
  return [
    "Connect to StageMics, the app on this computer that runs our actors' radio mics on the Allen & Heath dLive (scenes, cues, mics, effects, the Dante recorder, and scene markers to Shader).",
    "",
    `It is an MCP server over HTTP (streamable HTTP, no key): ${url}`,
    "",
    "- Claude Code: run  claude mcp add --transport http stagemics " + url,
    "- Claude Desktop or another agent: add a remote / streamable HTTP MCP server named \"stagemics\" with that URL.",
    "",
    "The StageMics app must be open. Once connected, call the status tool first and tell me what you see.",
    "Rules: tools marked [LIVE] change what the audience hears. During a show, only use them when I ask. panic mutes every mic. Reading tools (status, list_scenes, recorder_status, test_desk_connection…) are always fine.",
  ].join("\n");
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older web views: copy through a hidden text box.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function AgentCard() {
  const url = `http://127.0.0.1:${window.location.port || "80"}/mcp`;
  const message = agentMessage(url);
  const [tools, setTools] = useState<number | null | "error">(null);
  useEffect(() => {
    // The same check an agent makes: ask the app's MCP endpoint for its tools.
    fetch("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })
      .then((r) => r.json())
      .then((j: { result?: { tools?: unknown[] } }) => setTools(j.result?.tools?.length ?? "error"))
      .catch(() => setTools("error"));
  }, []);
  const copy = async (text: string, what: string) => toast((await copyText(text)) ? `${what} copied: paste it to your agent` : "Could not copy: select the text and copy it", false);
  return (
    <Card title="Connect an agent" right={<span className="inline-flex items-center gap-2 text-[13px] font-black" style={{ color: typeof tools === "number" ? "#B8F25C" : tools === "error" ? "#FF6B5E" : "#5A6273" }}><Dot color={typeof tools === "number" ? "#B8F25C" : tools === "error" ? "#FF6B5E" : "#5A6273"} />{typeof tools === "number" ? `${tools} tools ready` : tools === "error" ? "not answering" : "checking…"}</span>}>
      <span className="text-sm font-extrabold text-muted">An AI agent (Claude Code, Claude Desktop…) on this computer can run and troubleshoot StageMics through its MCP connection. Copy this message and paste it to the agent: it tells it how to connect and the rules for a live show.</span>
      <pre className="scroll-thin max-h-[220px] overflow-auto rounded-2xl bg-well p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap text-soft select-text">{message}</pre>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void copy(message, "Message")} className="inline-flex items-center gap-2 rounded-[14px] bg-lime px-4 py-2.5 text-[15px] font-black text-ink">
          Copy the message
        </button>
        <button type="button" onClick={() => void copy(`claude mcp add --transport http stagemics ${url}`, "Command")} className="rounded-[14px] bg-chip px-4 py-2.5 text-[15px] font-black">
          Copy the Claude Code command
        </button>
      </div>
      <span className="text-[13px] font-extrabold text-ghost">Only this computer can connect, and the app must be open. Commands that change what the audience hears are marked LIVE, so a careful agent asks first.</span>
    </Card>
  );
}
