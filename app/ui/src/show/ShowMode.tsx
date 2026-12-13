// Show mode: run the scene. Scenes on the left; the scene header with Activate / Next cue / End scene / Unmute all;
// the cue strip; one card per cast member with a big LIVE / MUTED toggle. What a card shows is what the
// desk reports, so a mute pressed on the surface shows here too.

import { useRef, useState } from "react";
import { castWithMics, fmtDb, holderOf, micLive, nextSceneFor, presetById, sceneById, sceneCheckState, shownTrim, strayMics, visibleScenes, type CheckState } from "../../../server/logic.ts";
import { AVATAR_PALETTE, FX_AMOUNTS, type Character, type FxAmount, type Runtime, type SoundScene, type SoundShow } from "../../../server/model.ts";
import { cmd, useOp } from "../lib/store.ts";
import { ask, Avatar, Icon, MeterBar, SideList, cx } from "../lib/ui.tsx";

const WINDOW = 5;

export function ShowMode({ drawer, setDrawer }: { drawer: boolean; setDrawer: (v: boolean) => void }) {
  const show = useOp((s) => s.show)!;
  const rt = useOp((s) => s.runtime)!;
  const pending = useOp((s) => s.pending);
  const deskMode = useOp((s) => s.settings!.desk.mode);
  const [fxFor, setFxFor] = useState<{ char: Character; mic: number } | null>(null);
  const [music, setMusic] = useState(false);
  const scene = sceneById(show, rt.selectedSceneId) ?? visibleScenes(show)[0] ?? null;
  const active = sceneById(show, rt.activeSceneId);
  const deskDown = deskMode === "desk" && rt.desk.status !== "connected";
  const strays = strayMics(show, rt, active);
  return (
    <div className="relative flex min-h-0 flex-1 flex-wrap">
      <SceneList show={show} rt={rt} selected={scene?.id ?? null} />
      <main className="flex min-w-0 flex-[999_1_420px] flex-col gap-5 px-5 pt-[22px] pb-7 lg:px-7">
        {deskDown && (
          <div className="flex items-center gap-3 rounded-[18px] bg-coral-bg px-[18px] py-3 text-[17px] font-black text-coral-text">
            <Icon name="warn" />
            <span className="flex-1">
              Desk {rt.desk.status === "connecting" ? "connecting" : "offline"}{rt.desk.error ? ` (${rt.desk.error})` : ""}: mic states may be out of date. Changes go out when it is back.
            </span>
            <button type="button" className="rounded-[14px] bg-coral px-5 py-2.5 text-base font-black text-[#1A0805]" onClick={() => void cmd("desk.reconnect")}>
              Reconnect
            </button>
          </div>
        )}
        {scene ? <SceneRun show={show} rt={rt} scene={scene} active={active?.id === scene.id} pending={pending} strays={strays} openFx={setFxFor} openMusic={() => setMusic(true)} /> : <EmptyShow />}
      </main>
      {fxFor && <FxPanel show={show} rt={rt} who={fxFor} onClose={() => setFxFor(null)} />}
      {music && <MusicPanel show={show} rt={rt} onClose={() => setMusic(false)} />}
      {drawer && <AllMics show={show} rt={rt} scene={active ?? scene} pending={pending} onClose={() => setDrawer(false)} />}
    </div>
  );
}

function EmptyShow() {
  return (
    <div className="rounded-[28px] border-2 border-dashed border-line2 p-10 text-xl font-extrabold text-muted">
      No scenes yet. Go to <b className="text-text">Build</b> and import the scenes from LiveStage.
    </div>
  );
}

function SceneList({ show, rt, selected }: { show: SoundShow; rt: Runtime; selected: string | null }) {
  const scenes = visibleScenes(show).filter((s) => !s.removed || s.id === rt.activeSceneId);
  const nextId = nextSceneFor(show, rt);
  return (
    <SideList name="scenes" label="Scenes">
      <div className="px-2.5 pb-2 text-[13px] font-extrabold tracking-[1.5px] text-muted">SCENES</div>
      {scenes.map((s) => {
        const sel = s.id === selected;
        const live = s.id === rt.activeSceneId;
        const cast = castWithMics(show, s);
        return (
          <button key={s.id} type="button" onClick={() => void cmd("scene.select", { scene: s.id })} className={cx("flex min-h-16 w-full touch-manipulation items-center gap-3 rounded-2xl border-2 px-3 py-3 text-left transition-[background-color,transform] duration-100 select-none [-webkit-tap-highlight-color:transparent] active:scale-[0.985]", live ? "border-lime bg-[#1E2A16]" : sel ? "border-[#3A4256] bg-[#1C2130]" : "border-transparent active:bg-[#161A24] hover:bg-[#12151D]")}>
            <span className={cx("inline-flex h-10 min-w-11 flex-none items-center justify-center rounded-xl px-2 text-[15px] font-black", live ? "bg-lime text-ink" : "bg-chip")}>{s.code}</span>
            <span className="flex min-w-0 flex-1 flex-col gap-[5px]">
              <span className={cx("truncate text-base font-extrabold", live && "text-lime")}>{s.name}</span>
              <span className="flex items-center gap-1">
                {cast.slice(0, 5).map(({ char }) => (
                  <span key={char.id} className="inline-flex size-6 items-center justify-center rounded-full text-[11px] font-black text-white" style={{ background: AVATAR_PALETTE[char.palette % 12].bg }}>
                    {char.name[0]}
                  </span>
                ))}
                {cast.length > 5 && <span className="ml-[3px] text-xs font-black text-muted">+{cast.length - 5}</span>}
                {!cast.length && <span className="text-xs font-extrabold text-ghost">no cast</span>}
              </span>
            </span>
            {live && <span className="rounded-full bg-lime px-2.5 py-1 text-xs font-black text-ink">LIVE</span>}
            {s.id === nextId && <span className="rounded-full bg-[#10303A] px-2.5 py-1 text-xs font-black text-[#8FE3F5]">NEXT</span>}
            {cast.length > 0 && <CheckBadge state={sceneCheckState(show, s)} />}
          </button>
        );
      })}
    </SideList>
  );
}

/** Small mark in the scene list: lime tick = backstage checked these mics; amber = changed since. */
function CheckBadge({ state }: { state: CheckState }) {
  if (state === "ok")
    return (
      <span aria-label="Backstage checked" title="Backstage checked the mics" className="inline-flex size-6 flex-none items-center justify-center rounded-full bg-lime text-ink">
        <Icon name="check" size={14} stroke={3.2} />
      </span>
    );
  if (state === "stale") return <span aria-label="Mics changed since the check" title="Mics changed since the check" className="size-3 flex-none rounded-full bg-amber" />;
  return null;
}

/** Under the scene title: has backstage checked this scene's mics, plus "next for backstage" and "check again". */
function BackstageStatus({ show, rt, scene, active }: { show: SoundShow; rt: Runtime; scene: SoundScene; active: boolean }) {
  const state = sceneCheckState(show, scene);
  const isNext = nextSceneFor(show, rt) === scene.id;
  const at = scene.checked ? new Date(scene.checked.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2.5">
      {state === "ok" && (
        <span className="inline-flex items-center gap-2 rounded-full bg-lime px-3.5 py-1.5 text-[15px] font-black text-ink">
          <Icon name="check" size={16} stroke={3.2} />
          Backstage checked · {scene.checked!.by} · {at}
        </span>
      )}
      {state === "stale" && <span className="rounded-full bg-amber-bg px-3.5 py-1.5 text-[15px] font-black text-amber-text">Mics changed since {scene.checked!.by}'s check</span>}
      {state === "none" && <span className="rounded-full bg-chip px-3.5 py-1.5 text-[15px] font-black text-muted">Not checked backstage</span>}
      {!active &&
        (isNext ? (
          <span className="rounded-full bg-[#10303A] px-3.5 py-1.5 text-[15px] font-black text-[#8FE3F5]">Next for backstage{rt.nextPinned ? "" : " (running order)"}</span>
        ) : (
          <button type="button" onClick={() => void cmd("scene.next", { scene: scene.id })} className="rounded-full border-2 border-[#8FE3F5] px-3.5 py-1 text-[15px] font-black text-[#8FE3F5]">
            Send to backstage as next
          </button>
        ))}
      {state !== "none" && (
        <button type="button" onClick={() => void cmd("scene.recheck", { scene: scene.id })} className="rounded-full border-2 border-line2 px-3.5 py-1 text-[15px] font-black text-soft">
          Ask to check again
        </button>
      )}
    </div>
  );
}

function SceneRun({ show, rt, scene, active, pending, strays, openFx, openMusic }: { show: SoundShow; rt: Runtime; scene: SoundScene; active: boolean; pending: Record<string, boolean>; strays: number[]; openFx: (w: { char: Character; mic: number }) => void; openMusic: () => void }) {
  const [cuesOpen, setCuesOpen] = useState(false);
  const cast = castWithMics(show, scene);
  const crowded = cast.length > 6;
  const cueIdx = active ? rt.cue : -1;
  const total = scene.cues.length;
  let start = 0;
  let end = total;
  if (total > WINDOW + 2 && !cuesOpen) {
    start = Math.max(0, Math.min(cueIdx - 1, total - WINDOW));
    end = start + WINDOW;
  }
  const next = active ? scene.cues[cueIdx + 1] : null;
  const activeScene = sceneById(show, rt.activeSceneId);
  return (
    <>
      <section className="flex flex-wrap items-center gap-4">
        <div className="min-w-0 flex-[1_1_320px]">
          <div className="text-[15px] font-extrabold tracking-[1px] text-muted">
            SCENE {scene.code} · {cast.length} MIC{cast.length === 1 ? "" : "S"}
            {scene.removed && <span className="ml-3 rounded-full bg-amber-bg px-2.5 py-1 text-xs text-amber-text">GONE FROM LIVESTAGE</span>}
          </div>
          <h1 className="mt-1 text-[38px] leading-[1.1] font-black">{scene.name}</h1>
          {cast.length > 0 && <BackstageStatus show={show} rt={rt} scene={scene} active={active} />}
          {cast.length > 0 && <LevelsBar show={show} rt={rt} scene={scene} />}
        </div>
        <div className="flex flex-wrap gap-3">
          <MusicButton show={show} rt={rt} onClick={openMusic} />
          {!active && (
            <button type="button" disabled={!total} onClick={() => void cmd("scene.activate", { scene: scene.id })} className="inline-flex items-center gap-2.5 rounded-[20px] bg-lime px-7 py-[18px] text-xl font-black text-ink disabled:opacity-40">
              <Icon name="play" size={22} stroke={2.6} />
              Activate scene
            </button>
          )}
          {active && (
            <>
              <button type="button" disabled={!next} onClick={() => void cmd("cue.next")} className="inline-flex items-center gap-3 rounded-[20px] px-6 py-3 text-left text-ink" style={{ background: next ? "#F4F6FA" : "#5A6273" }}>
                <span className="flex flex-col">
                  <span className="text-xl font-black">Next cue</span>
                  <span className="text-sm font-extrabold opacity-75">{next ? `Q${cueIdx + 2} · ${next.label}` : "Last cue"}</span>
                </span>
                <Icon name="next" size={26} stroke={2.6} />
              </button>
              <button
                type="button"
                onPointerDown={(e) => {
                  e.preventDefault();
                  void cmd("scene.end");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") void cmd("scene.end");
                }}
                className="inline-flex items-center gap-2.5 rounded-[20px] border-2 border-coral px-6 py-[18px] text-lg font-black text-coral-text"
              >
                <Icon name="stop" stroke={2.6} />
                End scene
              </button>
              {/* The opposite of MUTE ALL for this scene. Smaller, and on click rather than on press, so it is
                  never hit by a slip. */}
              <button
                type="button"
                onClick={() => void cmd("scene.unmuteAll")}
                title="Unmute every mic in this scene, whatever the cue says (Next cue puts the cue's mics back)"
                className="inline-flex items-center gap-2 self-center rounded-2xl border-2 border-lime px-4 py-2.5 text-[15px] font-black tracking-[0.5px] text-lime active:scale-95"
              >
                <Icon name="mic" size={18} stroke={2.6} />
                UNMUTE ALL
              </button>
            </>
          )}
        </div>
      </section>

      {!active && activeScene && (
        <div className="-mt-2 text-[15px] font-extrabold text-muted">
          Live now: scene {activeScene.code} · {activeScene.name}. Activating this one mutes its mics that are not in this scene.
        </div>
      )}

      <section aria-label="Cues" className="flex flex-wrap items-center gap-2.5">
        {start > 0 && (
          <button type="button" onClick={() => setCuesOpen(true)} className="rounded-2xl border-2 border-line bg-panel px-4 py-3 text-[15px] font-black text-muted">
            {start} earlier
          </button>
        )}
        {scene.cues.slice(start, end).map((q, k) => {
          const i = start + k;
          const cur = i === cueIdx;
          const done = i < cueIdx;
          return (
            <button key={q.id} type="button" onClick={() => void cmd("cue.go", { scene: scene.id, cue: i + 1 })} className="flex items-center gap-2.5 rounded-2xl border-2 py-2 pr-4 pl-2 text-left" style={{ borderColor: cur ? "#F4F6FA" : "#1E232D", background: cur ? "#F4F6FA" : "#12151C", color: cur ? "#0B0D12" : done ? "#7C8597" : "#DDE3EC" }}>
              <span className="inline-flex size-9 items-center justify-center rounded-[11px] text-sm font-black" style={{ background: cur ? "#0B0D12" : "#222837", color: cur ? "#F4F6FA" : "#C9D0DC" }}>
                Q{i + 1}
              </span>
              <span className="text-base font-extrabold">{q.label}</span>
              {Object.keys(q.fx).length > 0 && (
                <span aria-label="Has an effect" className="inline-flex size-6 items-center justify-center rounded-full bg-violet-bg text-[#C9B8FF]">
                  <Icon name="sparkle" size={13} />
                </span>
              )}
              {q.trigger.kind === "livestage" && (
                <span className="inline-flex items-center gap-1 rounded-full bg-cyan-bg px-[9px] py-1 text-xs font-black text-cyan-text">
                  <Icon name="link" size={13} />
                  LiveStage{q.trigger.at ? ` ${q.trigger.at}` : ""}
                </span>
              )}
            </button>
          );
        })}
        {(end < total || (cuesOpen && total > WINDOW + 2)) && (
          <button type="button" onClick={() => setCuesOpen(!cuesOpen)} className="rounded-2xl border-2 border-line bg-panel px-4 py-3 text-[15px] font-black text-soft">
            {cuesOpen ? "Show less" : `+${total - end} more`}
          </button>
        )}
        {!total && <span className="text-base font-extrabold text-ghost">No cues yet: add them in Build.</span>}
      </section>

      {active && <NextSignal show={show} rt={rt} />}

      {strays.map((n) => {
        const who = holderOf(show, activeScene, n)?.char.name ?? `Mic ${n}`;
        return (
          <div key={n} className="flex items-center gap-3.5 rounded-[18px] bg-amber-bg py-3 pr-3 pl-[18px] text-amber-text">
            <Icon name="warn" size={22} />
            <span className="flex-1 text-[17px] font-black">
              {who} is live — {activeScene ? "not in this scene" : "no scene is active"}
            </span>
            <button type="button" onClick={() => void cmd("mic", { who: n, live: false })} className="rounded-[14px] bg-amber px-5 py-2.5 text-base font-black text-[#1F1404]">
              Mute
            </button>
          </div>
        );
      })}

      <section aria-label="Mics in this scene" className="grid" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${crowded ? 200 : 270}px, 1fr))`, gap: crowded ? 12 : 18 }}>
        {cast.map(({ char, mic }) => (
          <MicCard key={char.id} show={show} rt={rt} scene={scene} char={char} mic={mic} crowded={crowded} pending={mic != null ? pending[mic] : undefined} openFx={openFx} />
        ))}
        {!cast.length && <div className="text-lg font-extrabold text-ghost">Nobody in this scene has a mic. Set the cast in Build.</div>}
      </section>
    </>
  );
}

/**
 * While a scene is live: are the next scene's packs on? (From the Dante feed: a pack that is off sends silence.)
 * Amber with the names when one is silent, so someone can go and check before the scene starts.
 */
function NextSignal({ show, rt }: { show: SoundShow; rt: Runtime }) {
  const next = sceneById(show, nextSceneFor(show, rt));
  const followsMutes = useOp((s) => s.settings?.audio.feedFollowsMutes ?? true);
  if (!rt.signal || !next) return null;
  // The Dante feed is muted with the channel: the next scene's packs cannot be heard until they go live.
  if (followsMutes) return null;
  const cast = castWithMics(show, next).filter((c) => c.mic != null && rt.signal![c.mic] !== undefined);
  if (!cast.length) return null;
  const silent = cast.filter((c) => rt.signal![c.mic!] === false);
  if (!silent.length)
    return (
      <div className="-mt-1 inline-flex items-center gap-2 self-start rounded-full bg-lime-card px-3.5 py-1.5 text-[14px] font-black text-lime">
        <Icon name="check" size={15} stroke={3} />
        Next, scene {next.code}: all {cast.length} packs are sending
      </div>
    );
  return (
    <div className="flex items-center gap-3.5 rounded-[18px] bg-amber-bg py-3 pr-3 pl-[18px] text-amber-text">
      <Icon name="warn" size={22} />
      <span className="flex-1 text-[17px] font-black">
        Next, scene {next.code}: no signal from {silent.map((c) => `${c.char.name} (mic ${c.mic})`).join(", ")}. Check {silent.length === 1 ? "the pack" : "the packs"} before it starts.
      </span>
    </div>
  );
}

function MicCard({ show, rt, scene, char, mic, crowded, pending, openFx }: { show: SoundShow; rt: Runtime; scene: SoundScene; char: Character; mic: number | null; crowded: boolean; pending: boolean | undefined; openFx: (w: { char: Character; mic: number }) => void }) {
  const live = mic != null ? micLive(show, rt, mic) : undefined;
  const fx = mic != null ? rt.fx[mic] : undefined;
  const preset = fx ? presetById(show, fx.preset) : null;
  const meterRaw = useOp((s) => (mic != null && s.meters ? s.meters.mics[mic] ?? null : null));
  const meter = mic != null && rt.meters !== null ? meterRaw : null;
  const signal = mic != null && rt.signal ? rt.signal[mic] : undefined;
  const recording = mic != null && rt.rec.open.some((o) => o.key === `m:${mic}`);
  const recall = useOp((s) => s.settings!.recallLevels);
  const saved = scene.levels?.[char.id];
  const trim = recall ? shownTrim(show, rt, scene, char.id) : 0;
  const isLive = scene.id === rt.activeSceneId;
  let flag = "";
  if (mic == null) flag = "No mic: assign one backstage";
  else if (pending !== undefined) flag = `Waiting for the desk: ${pending ? "live" : "mute"}`;
  else if (signal === false) flag = "No signal — check the pack";
  else if (meter !== null && live === false && meter > 0.3) flag = "Talking while muted";
  const on = live === true;
  const sz = crowded ? { av: 60, name: 22, pad: 14, radius: 22, gap: 10, btnPad: 11, btn: 17 } : { av: 88, name: 30, pad: 22, radius: 28, gap: 16, btnPad: 16, btn: 22 };
  const cardBg = on ? "#182016" : "#14171E";
  const fader = mic != null ? rt.channels[`input:${show.mics.find((m) => m.n === mic)?.channel}`]?.fader : undefined;
  // The name has the card's whole width (two lines at most) and gets smaller as it gets longer: never cut short.
  const nameSize = char.name.length > 18 ? sz.name * 0.8 : char.name.length > 10 ? sz.name * 0.9 : sz.name;
  return (
    <div className="flex flex-col border-2" style={{ borderRadius: sz.radius, padding: sz.pad, gap: crowded ? 8 : 12, background: cardBg, borderColor: on ? "#4C6A22" : flag ? "#7A5A1F" : "#1E232D" }}>
    <span className={cx("line-clamp-2 leading-[1.08] font-black [overflow-wrap:anywhere] [text-wrap:balance]", on && "text-lime")} style={{ fontSize: nameSize }} title={char.actor ? `${char.name} (${char.actor})` : char.name}>
      {char.name}
    </span>
    <div className="flex min-h-0 flex-1" style={{ gap: crowded ? 10 : 14 }}>
    <div className="flex min-w-0 flex-1 flex-col" style={{ gap: sz.gap }}>
      <button type="button" disabled={mic == null} onClick={() => mic != null && openFx({ char, mic })} aria-label={`Effects for ${char.name}`} className="flex items-center gap-3.5 border-0 bg-transparent p-0 text-left text-text">
        <span className="relative flex-none" style={{ width: sz.av, height: sz.av }}>
          <Avatar c={char} size={sz.av} ring={on ? "#B8F25C" : "#2A303D"} />
          <span className="absolute -right-1.5 -bottom-1.5 inline-flex size-[30px] items-center justify-center rounded-full border-[3px]" style={{ background: fx ? "#A78BFA" : "#222837", color: fx ? "#14102A" : "#7C8597", borderColor: cardBg }}>
            <Icon name="sparkle" size={14} stroke={2.6} />
          </span>
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          {char.actor && <span className="truncate text-[14px] font-extrabold text-muted">{char.actor}</span>}
          <span className="flex flex-wrap gap-1.5">
            <span className="inline-flex items-center rounded-full bg-chip px-2.5 py-1 text-[13px] font-black text-soft">{mic != null ? `MIC ${mic}` : "NO MIC"}</span>
            {recording && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[#3A1216] px-2.5 py-1 text-[13px] font-black text-[#FF8E84]" title="Being recorded">
                <span className="size-2 rounded-full bg-[#FF4B3E]" />
                REC
              </span>
            )}
            {saved !== undefined && (
              <span className="inline-flex items-center rounded-full bg-chip px-2.5 py-1 text-[13px] font-black text-muted" title="Saved level for this scene">
                SAVED {fmtDb(saved)}
              </span>
            )}
            {preset && fx && (
              <span className="inline-flex items-center rounded-full bg-violet-bg px-2.5 py-1 text-[13px] font-black text-violet-text">
                {preset.name}
                {fx.amount !== "medium" ? ` · ${fx.amount[0].toUpperCase()}${fx.amount.slice(1)}` : ""}
              </span>
            )}
          </span>
        </span>
      </button>
      {trim !== 0 && (
        <button
          type="button"
          title={isLive && saved !== undefined ? `Clear: back to the saved level (${fmtDb(saved)} dB)` : "Clear the trim"}
          aria-label={`Clear ${char.name}'s trim (${fmtDb(trim)} dB tonight)`}
          onClick={() => void clearTrim(char, isLive && saved !== undefined)}
          className="inline-flex items-center gap-1.5 self-start rounded-full bg-cyan-bg px-3 py-1 text-[13px] font-black text-cyan-text"
        >
          {fmtDb(trim)} dB tonight
          <Icon name="close" size={12} stroke={3} />
        </button>
      )}
      {mic != null && rt.meters !== null && <MeterBar value={meter ?? 0} on={on} />}
      {flag && (
        <div className="flex items-center gap-2 rounded-[14px] bg-amber-bg px-3 py-[9px] text-sm font-black text-[#FFC970]">
          <Icon name="warn" size={17} />
          {flag}
        </div>
      )}
      {mic != null && <LiveToggle live={live} mic={mic} name={char.name} pad={sz.btnPad} size={sz.btn} />}
    </div>
      {mic != null && <Fader name={char.name} level={fader} live={on} narrow={crowded} onSend={(db) => void cmd("level", { who: mic, db })} />}
    </div>
    </div>
  );
}

async function clearTrim(char: Character, movesFader: boolean) {
  if (movesFader && !(await ask(`Put ${char.name} back to their saved level now? Their fader moves on the desk.`, { ok: "Back to saved", danger: false }))) return;
  void cmd("trims.clear", { character: char.id });
}

/**
 * Under the scene title: Save levels (each cast member's fader as the desk has it now, recalled when the scene goes
 * live), when they were saved, and Clear all trims while any are carried.
 */
function LevelsBar({ show, rt, scene }: { show: SoundShow; rt: Runtime; scene: SoundScene }) {
  const recall = useOp((s) => s.settings!.recallLevels);
  const at = scene.levelsAt ? new Date(scene.levelsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  const anyTrim = recall && (Object.keys(rt.trims).length > 0 || scene.cast.some((id) => shownTrim(show, rt, scene, id) !== 0));
  const save = async () => {
    if (scene.levels && !(await ask(`Replace scene ${scene.code}'s saved levels with the faders as they are now?`, { ok: "Save levels", danger: false }))) return;
    void cmd("scene.saveLevels", { scene: scene.id });
  };
  const clearAll = async () => {
    if (!(await ask("Clear tonight's trims for everyone? Anyone in the live scene with a saved level goes back to it on the desk.", { ok: "Clear all trims", danger: false }))) return;
    void cmd("trims.clear");
  };
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-2.5">
      <button type="button" onClick={() => void save()} className="inline-flex items-center gap-2 rounded-full border-2 border-line2 px-3.5 py-1 text-[15px] font-black text-soft">
        Save levels
      </button>
      {scene.levels ? (
        <span className="text-[15px] font-black text-muted">
          Levels saved {at}
          {!recall && " · recall is off (Settings → General)"}
        </span>
      ) : (
        <span className="text-[15px] font-black text-ghost">No levels saved: the faders stay where they are when it goes live</span>
      )}
      {anyTrim && (
        <button type="button" onClick={() => void clearAll()} className="rounded-full border-2 border-cyan-text px-3.5 py-1 text-[15px] font-black text-cyan-text">
          Clear all trims
        </button>
      )}
    </div>
  );
}

const UNITY = 0x6b;
const faderDb = (lv: number) => (lv <= 0 ? "−∞" : `${Math.round((lv / 127) * 64 - 54)}`);

/**
 * The mic's desk fader, upright beside the card. Shows what the desk reports; dragging moves it from where it
 * is (a tap, or a press that does not move, changes nothing: a stray touch on a live mic must not jump its
 * level), sending the new level about 15 times a second and the final one on release. Double-click /
 * double-tap: back to 0 dB.
 */
function Fader({ name, level, live, narrow, onSend }: { name: string; level: number | undefined; live: boolean; narrow: boolean; onSend: (db: number | null) => void }) {
  const [drag, setDrag] = useState<number | null>(null);
  const track = useRef<HTMLDivElement>(null);
  const lastSent = useRef(0);
  /** Where the press started and the level then; `moved` once it went past a few pixels. */
  const grab = useRef<{ y: number; level: number; moved: boolean } | null>(null);
  const shown = drag ?? level;
  const known = shown !== undefined;
  const send = (lv: number, final: boolean) => {
    const now = Date.now();
    if (!final && now - lastSent.current < 66) return;
    lastSent.current = now;
    onSend(lv <= 0 ? null : (lv / 127) * 64 - 54);
  };
  const at = (clientY: number) => {
    const g = grab.current!;
    const h = track.current!.getBoundingClientRect().height || 1;
    let lv = Math.round(Math.max(0, Math.min(127, g.level + ((g.y - clientY) / h) * 127)));
    if (Math.abs(lv - UNITY) <= 2) lv = UNITY; // a light detent at 0 dB
    return lv;
  };
  const pct = known ? (shown! / 127) * 100 : 0;
  const w = narrow ? 40 : 48;
  return (
    <div className="flex flex-none flex-col items-center gap-1.5" style={{ width: w }}>
      <span className="text-[13px] font-black tabular-nums" style={{ color: known ? "#DDE3EC" : "#5A6273" }}>
        {known ? faderDb(shown!) : "–"}
      </span>
      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label={`${name} level`}
        aria-valuemin={-54}
        aria-valuemax={10}
        aria-valuenow={known ? Math.round((shown! / 127) * 64 - 54) : undefined}
        aria-valuetext={known ? `${faderDb(shown!)} dB` : "unknown"}
        aria-disabled={!known}
        className="relative w-full flex-1 cursor-ns-resize touch-none rounded-[14px] bg-ink outline-none focus-visible:ring-2 focus-visible:ring-soft"
        style={{ minHeight: narrow ? 120 : 150, opacity: known ? 1 : 0.4 }}
        onPointerDown={(e) => {
          if (!known) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          grab.current = { y: e.clientY, level: shown!, moved: false };
          setDrag(shown!);
        }}
        onPointerMove={(e) => {
          const g = grab.current;
          if (!g) return;
          if (!g.moved && Math.abs(e.clientY - g.y) < 4) return;
          g.moved = true;
          const lv = at(e.clientY);
          setDrag(lv);
          send(lv, false);
        }}
        onPointerUp={(e) => {
          const g = grab.current;
          if (g?.moved) send(at(e.clientY), true);
          grab.current = null;
          setDrag(null);
        }}
        onPointerCancel={() => {
          grab.current = null;
          setDrag(null);
        }}
        onDoubleClick={() => known && send(UNITY, true)}
        onKeyDown={(e) => {
          if (!known) return;
          const step = e.shiftKey ? 10 : 2;
          if (e.key === "ArrowUp") send(Math.min(127, level! + step), true);
          else if (e.key === "ArrowDown") send(Math.max(0, level! - step), true);
          else return;
          e.preventDefault();
        }}
      >
        <div className="absolute inset-x-0 bottom-0 rounded-[14px]" style={{ height: `${pct}%`, background: live ? "#3E5A1A" : "#2A303D" }} />
        <div className="absolute inset-x-1.5 h-0.5 rounded-full bg-[#5A6273]" style={{ bottom: `${(UNITY / 127) * 100}%` }} aria-hidden="true" />
        {known && <div className="absolute inset-x-0 h-3 -translate-y-1/2 rounded-full" style={{ top: `${100 - pct}%`, background: live ? "#B8F25C" : "#C9D0DC" }} aria-hidden="true" />}
      </div>
    </div>
  );
}

export function LiveToggle({ live, mic, name, pad, size }: { live: boolean | undefined; mic: number; name: string; pad: number; size: number }) {
  if (live === undefined)
    return (
      <button type="button" onClick={() => void cmd("mic", { who: mic, live: false })} aria-label={`Mute ${name} (state unknown)`} className="flex items-center justify-center gap-2.5 rounded-[18px] border-2 border-line2 bg-card font-black tracking-[1px] text-muted" style={{ padding: pad, fontSize: size }}>
        UNKNOWN
      </button>
    );
  return live ? (
    <button type="button" onClick={() => void cmd("mic", { who: mic, live: false })} aria-label={`Mute ${name}`} className="flex items-center justify-center gap-2.5 rounded-[18px] border-2 border-lime bg-lime font-black tracking-[1px] text-ink active:scale-[0.98]" style={{ padding: pad, fontSize: size }}>
      <Icon name="mic" size={22} stroke={2.6} />
      LIVE
    </button>
  ) : (
    <button type="button" onClick={() => void cmd("mic", { who: mic, live: true })} aria-label={`Unmute ${name}`} className="flex items-center justify-center gap-2.5 rounded-[18px] border-2 border-coral bg-coral-bg font-black tracking-[1px] text-coral-text active:scale-[0.98]" style={{ padding: pad, fontSize: size }}>
      <Icon name="micOff" size={22} stroke={2.6} />
      MUTED
    </button>
  );
}

function FxPanel({ show, rt, who, onClose }: { show: SoundShow; rt: Runtime; who: { char: Character; mic: number }; onClose: () => void }) {
  const cur = rt.fx[who.mic];
  const curPreset = cur ? presetById(show, cur.preset) : null;
  const amount: FxAmount = cur?.amount ?? "medium";
  const set = (preset: string, a: FxAmount) => void cmd("fx", { who: who.mic, preset, amount: a });
  const tiles = [{ id: "none", name: "None", desc: "Dry voice" }, ...show.presets.map((p) => ({ id: p.id, name: p.name, desc: p.desc }))];
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[rgba(5,7,10,0.72)] p-6" onClick={onClose}>
      <div role="dialog" aria-label={`Effects for ${who.char.name}`} className="flex w-full max-w-[560px] flex-col gap-[22px] rounded-[32px] border border-line2 bg-card p-7" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-4">
          <Avatar c={who.char} size={76} />
          <span className="flex flex-1 flex-col gap-0.5">
            <span className="text-[30px] font-black">{who.char.name}</span>
            <span className="text-[15px] font-extrabold text-muted">Voice effect · mic {who.mic}</span>
          </span>
          <button type="button" onClick={onClose} aria-label="Close" className="inline-flex size-12 items-center justify-center rounded-2xl bg-chip">
            <Icon name="close" stroke={2.8} />
          </button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          {tiles.map((t) => {
            const sel = t.id === "none" ? !curPreset : curPreset?.id === t.id;
            return (
              <button key={t.id} type="button" onClick={() => set(t.id, amount)} className="flex flex-col items-start gap-1 rounded-[22px] border-2 px-5 py-[18px] text-left" style={{ background: sel ? "#2A2347" : "#0F1218", borderColor: sel ? "#A78BFA" : "#2A303D", color: sel ? "#F1EBFF" : "#DDE3EC" }}>
                <span className="text-[22px] font-black">{t.name}</span>
                <span className="text-sm font-extrabold opacity-75">{t.desc || " "}</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-col gap-2.5">
          <span className="text-[13px] font-extrabold tracking-[1.5px] text-muted">AMOUNT</span>
          <div className="grid grid-cols-3 gap-2 rounded-[20px] bg-well p-1.5">
            {FX_AMOUNTS.map((a) => {
              const sel = !!curPreset && a === amount;
              return (
                <button key={a} type="button" disabled={!curPreset} onClick={() => curPreset && set(curPreset.id, a)} className="rounded-[15px] p-3.5 text-[17px] font-black capitalize" style={{ background: sel ? "#A78BFA" : "transparent", color: sel ? "#14102A" : !curPreset ? "#5A6273" : "#DDE3EC" }}>
                  {a}
                </button>
              );
            })}
          </div>
        </div>
        <button type="button" onClick={onClose} className="h-[60px] rounded-[20px] bg-text text-xl font-black text-ink">
          Done
        </button>
      </div>
    </div>
  );
}

function AllMics({ show, rt, scene, pending, onClose }: { show: SoundShow; rt: Runtime; scene: SoundScene | null; pending: Record<string, boolean>; onClose: () => void }) {
  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-[rgba(5,7,10,0.55)]" onClick={onClose}>
      <div role="dialog" aria-label="All mics" className="scroll-thin flex w-full max-w-[420px] flex-col gap-2.5 overflow-y-auto border-l border-line2 bg-panel px-[18px] py-[22px]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 px-1 pb-1.5">
          <span className="flex-1 text-[26px] font-black">All mics</span>
          <button type="button" onClick={onClose} aria-label="Close" className="inline-flex size-[46px] items-center justify-center rounded-[15px] bg-chip">
            <Icon name="close" stroke={2.8} />
          </button>
        </div>
        {show.mics.map((m) => {
          const h = holderOf(show, scene, m.n);
          const inScene = !!h?.inCast;
          const live = micLive(show, rt, m.n);
          const on = live === true;
          const deskName = rt.channels[`input:${m.channel}`]?.name;
          const fx = rt.fx[m.n];
          return (
            <div key={m.n} className="flex items-center gap-3 rounded-[18px] py-2 pr-2 pl-2.5" style={{ background: inScene ? "#181C25" : "transparent" }}>
              <span className="min-w-[30px] text-center text-base font-black text-muted">{m.n}</span>
              {h ? <Avatar c={h.char} size={40} /> : <span className="inline-flex size-10 items-center justify-center rounded-full bg-chip text-base font-black text-muted">?</span>}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={cx("truncate text-lg font-black", !h && "text-muted")}>{h?.char.name ?? "Nobody"}</span>
                <span className="truncate text-xs font-black">
                  {inScene && <span className="text-lime">IN THIS SCENE </span>}
                  <span className="text-ghost">In {m.channel}{deskName ? ` · ${deskName}` : ""}</span>
                  {fx && <span className="text-violet"> · {presetById(show, fx.preset)?.name}</span>}
                  {pending[m.n] !== undefined && <span className="text-amber"> · waiting for desk</span>}
                </span>
              </span>
              <button
                type="button"
                onClick={() => void cmd("mic", { who: m.n, live: live === undefined ? false : !on })}
                aria-label={(on ? "Mute " : "Unmute ") + (h?.char.name ?? `mic ${m.n}`)}
                className="h-11 w-[104px] rounded-[14px] border-2 text-[15px] font-black tracking-[0.5px]"
                style={live === undefined ? { borderColor: "#2A303D", background: "#151922", color: "#9AA3B2" } : { borderColor: on ? "#B8F25C" : "#FF6B5E", background: on ? "#B8F25C" : "#22141A", color: on ? "#0B0D12" : "#FF8E84" }}
              >
                {live === undefined ? "?" : on ? "LIVE" : "MUTED"}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The show-wide extras (Dante music players…): a button that is always there, lime while any of them is live. */
function MusicButton({ show, rt, onClick }: { show: SoundShow; rt: Runtime; onClick: () => void }) {
  const live = show.extras.filter((x) => rt.channels[`input:${x.channel}`]?.muted === false).length;
  return (
    <button type="button" onClick={onClick} aria-label={`Music: ${live} of ${show.extras.length} live`} className="inline-flex items-center gap-2.5 rounded-[20px] border-2 px-5 py-[18px] text-lg font-black" style={{ borderColor: live ? "#B8F25C" : "#2A303D", color: live ? "#B8F25C" : "#DDE3EC", background: "#12151C" }}>
      <Icon name="music" stroke={2.6} />
      Music
      {show.extras.length > 0 && <span className="rounded-full px-2 py-0.5 text-[13px] text-ink" style={{ background: live ? "#B8F25C" : "#5A6273" }}>{live}</span>}
    </button>
  );
}

function MusicPanel({ show, rt, onClose }: { show: SoundShow; rt: Runtime; onClose: () => void }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [input, setInput] = useState("");
  const save = (extras: { id?: string; name: string; channel: number }[]) => void cmd("extras.set", { extras });
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[rgba(5,7,10,0.72)] p-6" onClick={onClose}>
      <div role="dialog" aria-label="Music and extra channels" className="flex w-full max-w-[640px] flex-col gap-5 rounded-[32px] border border-line2 bg-card p-7" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3">
          <span className="inline-flex size-12 items-center justify-center rounded-2xl bg-chip text-lime">
            <Icon name="music" size={24} stroke={2.6} />
          </span>
          <span className="flex-1 text-[30px] font-black">Music</span>
          <button type="button" onClick={onClose} aria-label="Close" className="inline-flex size-12 items-center justify-center rounded-2xl bg-chip">
            <Icon name="close" stroke={2.8} />
          </button>
        </div>
        {show.extras.length === 0 && <div className="rounded-2xl border-2 border-dashed border-line2 p-6 text-lg font-extrabold text-muted">No channels yet. Add the desk inputs you play music from.</div>}
        <div className="grid gap-4" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))" }}>
          {show.extras.map((x) => {
            const st = rt.channels[`input:${x.channel}`];
            const live = st?.muted === undefined ? undefined : !st.muted;
            const on = live === true;
            return (
              <div key={x.id} className="flex gap-3.5 rounded-[26px] border-2 p-5" style={{ background: on ? "#182016" : "#14171E", borderColor: on ? "#4C6A22" : "#1E232D" }}>
                <div className="flex min-w-0 flex-1 flex-col gap-3">
                  <div className="flex items-start gap-2">
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[28px] leading-[1.05] font-black">{x.name}</span>
                      <span className="truncate text-[13px] font-black text-ghost">In {x.channel}{st?.name ? ` · ${st.name}` : ""}</span>
                    </span>
                    <button type="button" onClick={() => void ask(`Remove ${x.name} from the music panel? (The desk is not changed.)`, { ok: "Remove" }).then((y) => y && save(show.extras.filter((e) => e.id !== x.id)))} aria-label={`Remove ${x.name}`} className="inline-flex size-9 items-center justify-center rounded-xl text-ghost">
                      <Icon name="trash" size={18} />
                    </button>
                  </div>
                  <div className="flex-1" />
                  <button
                    type="button"
                    onClick={() => void cmd("extra", { extra: x.id, live: live === undefined ? false : !on })}
                    aria-label={(on ? "Mute " : "Unmute ") + x.name}
                    className="flex items-center justify-center gap-2.5 rounded-[18px] border-2 py-4 text-[22px] font-black tracking-[1px]"
                    style={live === undefined ? { borderColor: "#2A303D", background: "#151922", color: "#9AA3B2" } : { borderColor: on ? "#B8F25C" : "#FF6B5E", background: on ? "#B8F25C" : "#22141A", color: on ? "#0B0D12" : "#FF8E84" }}
                  >
                    <Icon name={on ? "mic" : "micOff"} size={22} stroke={2.6} />
                    {live === undefined ? "UNKNOWN" : on ? "LIVE" : "MUTED"}
                  </button>
                </div>
                <Fader name={x.name} level={st?.fader} live={on} narrow={false} onSend={(db) => void cmd("extra", { extra: x.id, db })} />
              </div>
            );
          })}
        </div>
        {adding ? (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              const ch = Number(input);
              if (!name.trim() || !(ch >= 1 && ch <= 128)) return;
              save([...show.extras, { name: name.trim(), channel: ch }]);
              setName("");
              setInput("");
              setAdding(false);
            }}
          >
            <label className="flex flex-[1_1_200px] flex-col gap-1 text-[13px] font-black text-muted">
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Dante 3" className="rounded-2xl border-2 border-line2 bg-ink px-4 py-3 text-lg font-black text-text" />
            </label>
            <label className="flex w-[130px] flex-col gap-1 text-[13px] font-black text-muted">
              Desk input
              <input value={input} onChange={(e) => setInput(e.target.value.replace(/\D/g, ""))} inputMode="numeric" placeholder="1–128" className="rounded-2xl border-2 border-line2 bg-ink px-4 py-3 text-lg font-black text-text" />
            </label>
            <button type="submit" className="rounded-2xl bg-lime px-5 py-3.5 text-lg font-black text-ink">Add</button>
            <button type="button" onClick={() => setAdding(false)} className="rounded-2xl px-4 py-3.5 text-lg font-black text-muted">Cancel</button>
          </form>
        ) : (
          <button type="button" onClick={() => setAdding(true)} className="inline-flex items-center gap-2 self-start rounded-2xl border-2 border-dashed border-line2 px-4 py-2.5 text-[15px] font-black text-soft">
            <Icon name="plus" size={16} stroke={2.6} />
            Add a channel
          </button>
        )}
      </div>
    </div>
  );
}
