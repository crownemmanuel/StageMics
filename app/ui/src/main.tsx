import "./app.css";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BuildMode } from "./build/BuildMode.tsx";
import { cmd, panic, useOp } from "./lib/store.ts";
import { AskDialog, Icon, Pill, ask, cx, fmtClock, fmtTime } from "./lib/ui.tsx";
import { PeerAsks, ShaderAsks } from "./settings/ShowNetwork.tsx";
import { openShaderStart, ShaderStartDialog } from "./settings/ShaderRecord.tsx";
import { RecorderMode } from "./recorder/RecorderMode.tsx";
import { BackstageDialog } from "./show/BackstageDialog.tsx";
import { SettingsMode } from "./settings/SettingsMode.tsx";
import { ShowMode } from "./show/ShowMode.tsx";
import { checkForUpdate, inDesktopApp, installUpdate, startUpdateChecks, useUpdater } from "./lib/updater.ts";

startUpdateChecks();

type Mode = "show" | "recorder" | "build" | "settings";
/** Old links (#build/desk, #build/backstage, #build/settings) open the same page on the Settings screen. */
const LEGACY: Record<string, string> = { desk: "#settings/desk", backstage: "#settings/backstage", settings: "#settings" };
const readMode = (): Mode => {
  const old = location.hash.match(/^#build\/(desk|backstage|settings)\b/);
  if (old) history.replaceState(null, "", LEGACY[old[1]]);
  const h = location.hash;
  return h.startsWith("#settings") ? "settings" : h.startsWith("#build") ? "build" : h.startsWith("#recorder") ? "recorder" : "show";
};

function App() {
  const [mode, setMode] = useState<Mode>(readMode);
  const [drawer, setDrawer] = useState(false);
  const [qr, setQr] = useState(false);
  const [updates, setUpdates] = useState(false);
  const connected = useOp((s) => s.connected);
  const ready = useOp((s) => !!s.show && !!s.runtime && !!s.settings);
  useEffect(() => {
    const f = () => setMode(readMode());
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  useEffect(() => {
    const f = () => setUpdates(true);
    window.addEventListener("mics:updates", f);
    return () => window.removeEventListener("mics:updates", f);
  }, []);
  const go = (m: Mode, page?: string) => {
    location.hash = m === "show" ? "" : `#${m}${page ? `/${page}` : ""}`;
    setMode(m);
  };
  return (
    <div className="flex min-h-screen flex-col bg-ink text-text">
      <TopBar mode={mode} go={go} openDrawer={() => setDrawer(true)} openQr={() => setQr(true)} openUpdates={() => setUpdates(true)} />
      <ManualBanner />
      {!connected && (
        <div className="flex items-center gap-3 bg-coral px-6 py-3 text-[17px] font-black text-[#1A0805]">
          <Icon name="warn" /> Not connected to the mic service: reconnecting… (MUTE ALL still tries)
        </div>
      )}
      {ready ? mode === "show" ? <ShowMode drawer={drawer} setDrawer={setDrawer} /> : mode === "recorder" ? <RecorderMode /> : mode === "settings" ? <SettingsMode /> : <BuildMode /> : <div className="p-10 text-xl font-extrabold text-muted">Connecting…</div>}
      {qr && <BackstageDialog onClose={() => setQr(false)} />}
      {updates && <UpdateDialog onClose={() => setUpdates(false)} />}
      <PeerAsks />
      <ShaderStartDialog />
      <ShaderAsks />
      <AskDialog />
      <Toast />
    </div>
  );
}

function TopBar({ mode, go, openDrawer, openQr, openUpdates }: { mode: Mode; go: (m: Mode, page?: string) => void; openDrawer: () => void; openQr: () => void; openUpdates: () => void }) {
  const up = useUpdater();
  const rt = useOp((s) => s.runtime);
  const show = useOp((s) => s.show);
  const settings = useOp((s) => s.settings);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 5000);
    return () => clearInterval(t);
  }, []);
  const liveCount = rt && show ? show.mics.filter((m) => rt.channels[`input:${m.channel}`]?.muted === false).length : 0;
  const desk = rt?.desk;
  const dry = settings?.desk.mode === "dry";
  const deskColor = dry ? "#A78BFA" : desk?.status === "connected" ? "#B8F25C" : desk?.status === "connecting" ? "#FFB547" : "#FF6B5E";
  const deskText = dry ? "dLive · dry run" : desk?.status === "connected" ? "dLive" : desk?.status === "connecting" ? "dLive · connecting" : "dLive · offline";
  const ls = rt?.livestage.lastAt;
  const lsAge = ls ? Date.now() - ls : Infinity;
  const lsColor = lsAge < 20000 ? "#B8F25C" : lsAge < 120000 ? "#FFB547" : "#5A6273";
  const cloud = settings?.sync.mode === "cloud";
  const syncColor = cloud ? (rt?.cloud.status === "live" ? "#B8F25C" : rt?.cloud.status === "connecting" ? "#FFB547" : "#FF6B5E") : "#B8F25C";
  return (
    <header className="flex flex-wrap items-center gap-4 border-b border-line px-6 py-4">
      <div className="mr-2 flex items-center gap-3">
        <div className="flex size-10 items-center justify-center rounded-xl bg-lime text-ink">
          <Icon name="mic" size={22} />
        </div>
        <span className="text-[22px] font-black tracking-[0.5px]">StageMics</span>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => go("settings", "desk")} className="rounded-full" title={dry ? "Dry run: nothing is sent to the desk. Open Settings → Desk & mics to connect it." : `${desk ? `${desk.error ?? `${desk.host}:${desk.port}`} · ` : ""}Settings → Desk & mics`}>
          <Pill color={deskColor}>{deskText}</Pill>
        </button>
        <Pill color={lsColor} title={rt?.livestage.from ? `Last from ${rt.livestage.from}: ${rt.livestage.lastCommand}` : "Nothing from LiveStage yet"}>LiveStage</Pill>
        <button type="button" onClick={openQr} className="rounded-full" title={rt?.cloud.error ?? "Backstage mic check: show the QR code"}>
          <Pill color={syncColor}>{cloud ? "Cloud sync" : "Local sync"}</Pill>
        </button>
        {/* While recording the REC pill says it all (amber when the audio stops). */}
        {rt && rt.audio.source !== "off" && rt.rec.state !== "recording" && (
          <button type="button" onClick={() => go("build", "dante")} className="rounded-full" title={rt.audio.error ?? `${rt.audio.device ?? ""}${rt.audio.rate ? ` · ${rt.audio.rate / 1000} kHz` : ""}`}>
            <Pill color={rt.audio.status === "running" ? (rt.audio.silent ? "#FFB547" : "#B8F25C") : rt.audio.status === "starting" ? "#FFB547" : "#FF6B5E"}>
              {rt.audio.source === "test" ? "Test signal" : "Dante"}
              {rt.audio.status === "error" ? " · offline" : rt.audio.silent ? " · silent" : ""}
            </Pill>
          </button>
        )}
        {rt?.rec.state === "recording" && <RecPill onClick={() => go("recorder")} />}
        {rt && settings?.shader.enabled && <VideoPill onClick={() => go("settings", "general")} />}
        {up.phase === "available" && (
          <button type="button" onClick={openUpdates} className="rounded-full" title="A newer version of StageMics is published">
            <Pill color="#8FE3F5">Update {up.version}</Pill>
          </button>
        )}
      </div>
      <div className="flex-1" />
      {mode === "show" && (
        <button type="button" onClick={openDrawer} className="inline-flex items-center gap-2.5 rounded-2xl border-2 border-line2 bg-panel px-[18px] py-[11px] text-base font-black">
          <Icon name="grid" />
          All mics
          <span className="rounded-full px-2.5 py-0.5 text-[13px] text-ink" style={{ background: liveCount ? "#B8F25C" : "#5A6273" }}>{liveCount}</span>
        </button>
      )}
      <button type="button" onClick={openQr} aria-label="Backstage QR code" className="inline-flex size-[50px] items-center justify-center rounded-2xl border-2 border-line2 bg-panel">
        <Icon name="qr" size={22} />
      </button>
      <nav aria-label="Mode" className="flex rounded-full bg-card p-1">
        {(["show", "recorder", "build"] as Mode[]).map((m) => (
          <button key={m} type="button" onClick={() => go(m)} className={cx("rounded-full px-[18px] py-2.5 text-[15px]", mode === m ? "bg-text font-black text-ink" : "font-extrabold text-dim")}>
            {m === "show" ? "Show" : m === "recorder" ? "Recorder" : "Build"}
          </button>
        ))}
        <button type="button" onClick={() => go("settings")} aria-label="Settings" title="Settings" className={cx("inline-flex items-center justify-center rounded-full px-3.5 py-2.5", mode === "settings" ? "bg-text text-ink" : "text-dim")}>
          <Icon name="gear" size={20} stroke={mode === "settings" ? 2.6 : 2.2} />
        </button>
      </nav>
      <ManualButton />
      <button
        type="button"
        onPointerDown={(e) => {
          e.preventDefault();
          panic();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") panic();
        }}
        className="inline-flex items-center gap-2.5 rounded-2xl bg-coral px-[22px] py-3 text-base font-black tracking-[0.5px] text-[#1A0805] active:scale-95"
      >
        <Icon name="micOff" />
        MUTE ALL
      </button>
    </header>
  );
}

/**
 * Manual takeover: the SOS when the show goes out of sync. One press and StageMics ignores show commands from
 * LiveStage and every other remote source (they are still counted and logged); the operator runs it by hand.
 */
function ManualButton() {
  const on = useOp((s) => s.runtime?.manual.on ?? false);
  const toggle = async () => {
    if (!on) return void cmd("manual.set", { on: true });
    if (await ask("End Manual takeover? StageMics will follow commands from LiveStage and other apps again (nothing that was ignored is replayed).", { ok: "Follow remote commands", danger: false })) void cmd("manual.set", { on: false });
  };
  return (
    <button type="button" onClick={() => void toggle()} title={on ? "Manual takeover is on: remote commands are ignored" : "Manual takeover: ignore every command from LiveStage and other apps, run the show by hand"} className={cx("inline-flex items-center gap-2 rounded-2xl px-[18px] py-3 text-base font-black tracking-[0.5px]", on ? "bg-amber text-ink" : "border-2 border-line2 bg-panel text-soft")}>
      <Icon name={on ? "warn" : "link"} />
      {on ? "MANUAL" : "Manual"}
    </button>
  );
}

function ManualBanner() {
  const m = useOp((s) => s.runtime?.manual);
  if (!m?.on) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 bg-amber px-6 py-3 text-[17px] font-black text-ink">
      <Icon name="warn" />
      <span className="flex-1">
        MANUAL TAKEOVER: commands from LiveStage and other apps are ignored. Run the show from here.
        <span className="ml-2 font-extrabold opacity-80">{m.ignored ? `${m.ignored} ignored · last: ${m.last?.cmd} from ${m.last?.from}, ${m.last ? fmtTime(m.last.at) : ""}` : "Nothing ignored yet."}</span>
      </span>
      <button type="button" onClick={() => void ask("End Manual takeover? StageMics will follow commands from LiveStage and other apps again (nothing that was ignored is replayed).", { ok: "Follow remote commands", danger: false }).then((y) => y && cmd("manual.set", { on: false }))} className="rounded-xl bg-ink px-4 py-2 text-[15px] font-black text-text">
        Follow remote commands again
      </button>
    </div>
  );
}

/** Red in the top bar while recording, with the time; amber when something needs a look. Opens the Recorder. */
function RecPill({ onClick }: { onClick: () => void }) {
  const rec = useOp((s) => s.runtime!.rec);
  const pulse = useOp((s) => s.meters?.rec ?? null);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const sec = pulse && pulse.rate ? pulse.pos / pulse.rate : rec.session ? (Date.now() - rec.session.startedAt) / 1000 : 0;
  const trouble = rec.warnings.length > 0 || !!rec.error;
  return (
    <button type="button" onClick={onClick} title={trouble ? rec.warnings.join("\n") : "Recording: open the Recorder"} className="inline-flex items-center gap-2 rounded-full px-3.5 py-2 text-sm font-black" style={{ background: trouble ? "#3A2A0E" : "#3A1216", color: trouble ? "#FFD58F" : "#FF8E84" }}>
      <span className="size-2.5 animate-pulse rounded-full" style={{ background: trouble ? "#FFB547" : "#FF4B3E" }} />
      REC {fmtClock(sec, true)}
    </button>
  );
}

/** Shader's video recorder: green while it records and has every marker, amber when it is not recording or markers wait, red when it does not answer. */
function VideoPill({ onClick }: { onClick: () => void }) {
  const sh = useOp((s) => s.runtime!.shader);
  const bad = sh.state === "error" || sh.state === "off";
  const color = bad ? "#FF6B5E" : sh.state === "connecting" ? "#FFB547" : sh.recording && !sh.pending ? "#B8F25C" : "#FFB547";
  const text = bad ? "Video · not answering" : sh.state === "connecting" ? "Video · connecting" : !sh.recording ? "Video · not recording" : sh.pending ? `Video · ${sh.pending} waiting` : "Video · REC";
  const [menu, setMenu] = useState(false);
  // Not recording, connected, and Shader may be started from here: the pill opens a small menu.
  const canStart = sh.state === "connected" && !sh.recording && sh.canRecord !== false;
  return (
    <span className="relative">
      <button type="button" onClick={() => (canStart ? setMenu((m) => !m) : onClick())} className="rounded-full" title={sh.error ?? (sh.take ? `Shader is recording “${sh.take.name ?? "a take"}”: scene markers go there` : "Shader is not recording: scene markers are not sent")}>
        <Pill color={color}>{text}</Pill>
      </button>
      {menu && (
        <span className="absolute top-full left-0 z-50 mt-2 flex w-[210px] flex-col gap-1 rounded-2xl border border-line2 bg-card p-2" onMouseLeave={() => setMenu(false)}>
          <button type="button" onClick={() => { setMenu(false); openShaderStart(); }} className="rounded-xl bg-coral px-3 py-2 text-left text-[14px] font-black text-ink">
            Start recording…
          </button>
          <button type="button" onClick={() => { setMenu(false); onClick(); }} className="rounded-xl px-3 py-2 text-left text-[14px] font-black hover:bg-chip">
            Shader settings
          </button>
        </span>
      )}
    </span>
  );
}

/** Check for updates / install one (desktop app only). Same rules as LiveStage: only on a press, never mid-scene. */
function UpdateDialog({ onClose }: { onClose: () => void }) {
  const up = useUpdater();
  const rt = useOp((s) => s.runtime);
  const show = useOp((s) => s.show);
  const version = rt?.appVersion ?? "";
  const active = rt?.activeSceneId ? show?.scenes.find((x) => x.id === rt.activeSceneId) : null;
  const recording = rt?.rec.state === "recording";
  useEffect(() => {
    if (inDesktopApp && up.phase !== "available" && up.phase !== "downloading" && up.phase !== "installing") void checkForUpdate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const busy = up.phase === "downloading" || up.phase === "installing";
  const pct = up.progress && up.progress.total ? Math.round((up.progress.done / up.progress.total) * 100) : null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(5,7,10,0.72)] p-6" onClick={busy ? undefined : onClose}>
      <div role="dialog" aria-label="Updates" className="flex w-full max-w-[560px] flex-col gap-4 rounded-[28px] border border-line2 bg-card p-7" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3">
          <span className="flex-1 text-[28px] font-black">Updates</span>
          {!busy && (
            <button type="button" onClick={onClose} aria-label="Close" className="inline-flex size-11 items-center justify-center rounded-2xl bg-chip">
              <Icon name="close" stroke={2.8} />
            </button>
          )}
        </div>
        <div className="text-[17px] font-extrabold text-soft">This computer: StageMics {version}</div>
        {!inDesktopApp && <div className="text-[15px] font-extrabold text-muted">Updates install in the desktop app. This copy runs from the source (pnpm serve): update it with git.</div>}
        {up.phase === "checking" && <div className="text-[17px] font-extrabold text-muted">Checking GitHub…</div>}
        {up.phase === "current" && <div className="text-[17px] font-black text-lime">You have the newest version.</div>}
        {(up.phase === "available" || busy) && (
          <>
            <div className="text-[20px] font-black">Version {up.version} is ready to install</div>
            {up.notes && <div className="scroll-thin max-h-[200px] overflow-y-auto rounded-2xl bg-well p-4 text-[15px] font-bold whitespace-pre-wrap text-dim">{up.notes}</div>}
            {active && !busy && <div className="rounded-2xl bg-amber-bg px-4 py-3 text-[15px] font-black text-amber-text">Scene {active.code} is active. End the scene first: the app restarts to install.</div>}
            {recording && !busy && <div className="rounded-2xl bg-amber-bg px-4 py-3 text-[15px] font-black text-amber-text">The show is being recorded. Stop the recording first (Recorder).</div>}
            <button type="button" disabled={busy || !!active || recording} onClick={() => void installUpdate(active ? active.code : null)} className="h-14 rounded-[18px] bg-lime text-[19px] font-black text-ink disabled:opacity-50">
              {up.phase === "downloading" ? `Downloading${pct !== null ? ` ${pct}%` : "…"}` : up.phase === "installing" ? "Installing and restarting…" : `Install ${up.version} and restart`}
            </button>
            <span className="text-[13px] font-extrabold text-ghost">The desk keeps every mic as it is while the app restarts (a few seconds).</span>
          </>
        )}
        {up.error && <div className="rounded-2xl bg-coral-bg px-4 py-3 text-[15px] font-black text-coral-text">{up.error}</div>}
        {inDesktopApp && !busy && up.phase !== "checking" && (
          <button type="button" onClick={() => void checkForUpdate()} className="self-start rounded-[14px] bg-chip px-4 py-2.5 text-[15px] font-black">
            Check again
          </button>
        )}
      </div>
    </div>
  );
}

function Toast() {
  const t = useOp((s) => s.toast);
  if (!t) return null;
  return (
    <div className={cx("fixed bottom-6 left-1/2 z-50 max-w-[90vw] -translate-x-1/2 rounded-2xl px-6 py-4 text-[17px] font-black shadow-2xl", t.bad ? "bg-coral text-[#1A0805]" : "bg-text text-ink")} role="status">
      {t.text}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
