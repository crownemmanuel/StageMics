// Build mode library pages: characters, effect presets, and the LiveStage import dialog.
// (Desk, Backstage and the general settings live on the Settings screen: settings/SettingsPages.tsx.)

import { useEffect, useRef, useState } from "react";
import { levelToDb, type DliveKind } from "../../../../shared/dlive.ts";
import { presetWarnings } from "../../../server/logic.ts";
import { AVATAR_PALETTE, type Character, type EffectPreset, type FxSend, type WatchChannel } from "../../../server/model.ts";
import { cmd, toast, useOp } from "../lib/store.ts";
import { characterPhoto } from "../lib/photo.ts";
import { ask, Avatar, Icon, SectionLabel, cx } from "../lib/ui.tsx";
import { Card, EditText, IconBtn } from "./BuildMode.tsx";

// ---------------------------------------------------------------- characters

async function uploadPhoto(id: string, file: File) {
  try {
    const { data, thumb } = await characterPhoto(file);
    const r = await fetch(`/api/photo/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data, thumb }) });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error);
  } catch (e) {
    toast(`Photo: ${e instanceof Error ? e.message : e}`, true);
  }
}

export function CharactersPage() {
  const show = useOp((s) => s.show)!;
  return (
    <>
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="flex-1 text-[40px] leading-[1.1] font-black">Characters</h1>
        <button type="button" onClick={() => void cmd("character.save", { name: "New character" })} className="inline-flex items-center gap-2 rounded-2xl bg-lime px-5 py-3 text-base font-black text-ink">
          <Icon name="plus" size={18} stroke={2.6} />
          Add character
        </button>
      </div>
      <div className="grid gap-4" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(330px, 1fr))" }}>
        {show.characters.map((c) => (
          <CharacterCard key={c.id} c={c} />
        ))}
      </div>
    </>
  );
}

function CharacterCard({ c }: { c: Character }) {
  const show = useOp((s) => s.show)!;
  const file = useRef<HTMLInputElement>(null);
  const save = (patch: Record<string, unknown>) => void cmd("character.save", { id: c.id, name: c.name, ...patch });
  // Scenes where this character has a mic of their own (the mic chart, a backstage swap): those win over the default.
  const own = show.scenes.filter((s) => !s.removed && s.cast.includes(c.id) && c.id in s.mics);
  const setMic = async (mic: number | null) => {
    if (!own.length) return save({ defaultMic: mic });
    const list = own.slice(0, 6).map((s) => `${s.code} ${s.name.split(" · ")[0]} (${s.mics[c.id] ? `mic ${s.mics[c.id]}` : "no mic"})`).join(", ");
    const all = await ask(`${c.name} has a mic of their own in ${own.length} scene${own.length === 1 ? "" : "s"}: ${list}${own.length > 6 ? "…" : ""}. Use ${mic ? `mic ${mic}` : "no mic"} there too?`, { ok: "Use it in every scene", danger: false });
    save({ defaultMic: mic, applyToScenes: all });
  };
  const scenes = show.scenes.filter((s) => s.cast.includes(c.id) || s.walkOns?.includes(c.id)).length;
  return (
    <div className="flex flex-col gap-4 rounded-[28px] border-2 border-line bg-panel p-5">
      <div className="flex items-center gap-4">
        <button type="button" onClick={() => file.current?.click()} aria-label={`Photo of ${c.name}`} className="relative">
          <Avatar c={c} size={88} />
          <span className="absolute -right-1 -bottom-1 inline-flex size-8 items-center justify-center rounded-full border-[3px] border-panel bg-chip">
            <Icon name="camera" size={15} />
          </span>
        </button>
        <input
          ref={file}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void uploadPhoto(c.id, f);
            e.target.value = "";
          }}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <EditText value={c.name} onCommit={(v) => v && save({ name: v })} ariaLabel="Name" className="field h-12 text-[22px] font-black" maxLength={40} />
          <EditText value={c.actor ?? ""} onCommit={(v) => save({ actor: v })} ariaLabel="Played by" placeholder="Played by (actor)" className="field h-10 text-[15px]" maxLength={80} />
          <span className="text-[13px] font-extrabold text-muted">{scenes === 1 ? "In 1 scene" : `In ${scenes} scenes`}</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-full bg-well p-1">
          {(["male", "female"] as const).map((g) => (
            <button key={g} type="button" onClick={() => save({ gender: g })} className={cx("rounded-full px-4 py-2 text-sm capitalize", c.gender === g ? "bg-text font-black text-ink" : "font-extrabold text-dim")}>
              {g}
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-pressed={!!c.nonSpeaking}
          title="Non-speaking: in scenes but never on a mic. Shows on the green room TV, not on the mic screens."
          onClick={() => save({ nonSpeaking: !c.nonSpeaking })}
          className={cx("rounded-full px-4 py-2 text-sm", c.nonSpeaking ? "bg-text font-black text-ink" : "bg-well font-extrabold text-dim")}
        >
          Non-speaking
        </button>
        {!c.nonSpeaking && <select className="field h-10 flex-1" value={c.defaultMic ?? ""} onChange={(e) => void setMic(e.target.value ? Number(e.target.value) : null)} aria-label="Default mic">
          <option value="">No mic</option>
          {show.mics.map((m) => {
            const other = show.characters.find((x) => x.id !== c.id && x.defaultMic === m.n);
            return (
              <option key={m.n} value={m.n}>
                Mic {m.n}
                {other ? ` (also ${other.name})` : ""}
              </option>
            );
          })}
        </select>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {AVATAR_PALETTE.map((p, i) => (
          <button key={i} type="button" aria-label={`Colour ${i + 1}`} onClick={() => save({ palette: i })} className="size-7 rounded-full" style={{ background: p.bg, boxShadow: c.palette === i ? "0 0 0 3px #F4F6FA" : undefined }} />
        ))}
        <span className="flex-1" />
        {c.photo && (
          <button type="button" onClick={() => void cmd("character.photo", { id: c.id, photo: null })} className="rounded-xl px-2.5 py-1.5 text-xs font-black text-muted hover:bg-chip">
            Remove photo
          </button>
        )}
        <IconBtn icon="trash" label={`Delete ${c.name}`} onClick={() => void ask(`Delete ${c.name}? They leave every scene and cue.`, { ok: "Delete" }).then((y) => y && cmd("character.remove", { id: c.id }))} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- effect presets

const FX_SEND_KINDS: { kind: FxSend["kind"]; label: string }[] = [
  { kind: "monoFxSend", label: "Mono FX send" },
  { kind: "stereoFxSend", label: "Stereo FX send" },
];
const WATCH_KINDS: { kind: WatchChannel["kind"]; label: string }[] = [
  { kind: "fxReturn", label: "FX return" },
  { kind: "dca", label: "DCA" },
];

export function PresetsPage() {
  const show = useOp((s) => s.show)!;
  return (
    <>
      <div className="flex flex-wrap items-center gap-4">
        <h1 className="flex-1 text-[40px] leading-[1.1] font-black">Effect presets</h1>
        <button type="button" onClick={() => void cmd("preset.save", { preset: { name: "New effect", desc: "", sends: [{ kind: "monoFxSend", number: 1, db: 0 }], watch: [], fadeIn: 1, fadeOut: 1 } })} className="inline-flex items-center gap-2 rounded-2xl bg-lime px-5 py-3 text-base font-black text-ink">
          <Icon name="plus" size={18} stroke={2.6} />
          Add effect
        </button>
      </div>
      <p className="-mt-3 max-w-[760px] text-[15px] font-extrabold text-muted">
        An effect sends the mic's channel into the desk's FX sends at these levels (at amount Medium; Light is 10 dB less, Full 6 dB more). Clearing it puts the sends back where they were.
      </p>
      <div className="grid gap-5" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(420px, 1fr))" }}>
        {show.presets.map((p) => (
          <PresetCard key={p.id} p={p} />
        ))}
      </div>
    </>
  );
}

function PresetCard({ p }: { p: EffectPreset }) {
  const rt = useOp((s) => s.runtime)!;
  const save = (patch: Partial<EffectPreset>) => void cmd("preset.save", { preset: { ...p, ...patch } });
  const warnings = presetWarnings(p, rt);
  const name = (kind: DliveKind, n: number) => rt.channels[`${kind}:${n}`]?.name;
  return (
    <Card
      icon="sparkle"
      title={<EditText value={p.name} onCommit={(v) => v && save({ name: v })} ariaLabel="Effect name" className="field h-12 w-full border-transparent bg-transparent px-2 text-2xl font-black hover:border-line2" maxLength={30} />}
      right={<IconBtn icon="trash" label={`Delete ${p.name}`} onClick={() => void ask(`Delete the effect ${p.name}? Cues that use it lose it.`, { ok: "Delete" }).then((y) => y && cmd("preset.remove", { id: p.id }))} />}
    >
      <EditText value={p.desc} onCommit={(v) => save({ desc: v })} placeholder="Short description (Delay + hall)" ariaLabel="Description" maxLength={40} />
      {warnings.map((w) => (
        <div key={w} className="flex items-center gap-2 rounded-2xl bg-amber-bg px-4 py-3 text-[15px] font-black text-amber-text">
          <Icon name="warn" size={18} />
          {w}: this effect is silent
        </div>
      ))}
      <SectionLabel>Sends</SectionLabel>
      {p.sends.map((s, i) => {
        const setS = (patch: Partial<FxSend>) => save({ sends: p.sends.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
        const pct = Math.max(0, Math.min(100, ((s.db + 54) / 64) * 100));
        return (
          <div key={i} className="flex flex-wrap items-center gap-2.5">
            <select className="field h-10 w-[150px] text-sm" value={s.kind} onChange={(e) => setS({ kind: e.target.value as FxSend["kind"] })} aria-label="Send type">
              {FX_SEND_KINDS.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
            <select className="field h-10 w-[150px] text-sm" value={s.number} onChange={(e) => setS({ number: Number(e.target.value) })} aria-label="Send number">
              {Array.from({ length: 16 }, (_, k) => k + 1).map((n) => (
                <option key={n} value={n}>
                  {n}
                  {name(s.kind, n) ? ` ${name(s.kind, n)}` : ""}
                </option>
              ))}
            </select>
            <div className="h-2.5 min-w-[60px] flex-1 overflow-hidden rounded-full bg-ink">
              <div className="h-full rounded-full bg-violet" style={{ width: `${pct}%` }} />
            </div>
            <NumberField value={s.db} min={-54} max={10} step={0.5} suffix="dB" onCommit={(v) => setS({ db: v })} label="Level" />
            <IconBtn icon="close" label="Remove send" onClick={() => save({ sends: p.sends.filter((_, j) => j !== i) })} />
          </div>
        );
      })}
      <button type="button" onClick={() => save({ sends: [...p.sends, { kind: "monoFxSend", number: 1, db: 0 }] })} className="self-start rounded-xl border-2 border-dashed border-[#3A4256] px-3.5 py-2 text-sm font-black text-dim">
        + Send
      </button>
      <SectionLabel>Needs open on the desk</SectionLabel>
      {p.watch.map((w, i) => {
        const st = rt.channels[`${w.kind}:${w.number}`];
        const setW = (patch: Partial<WatchChannel>) => save({ watch: p.watch.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
        return (
          <div key={i} className="flex flex-wrap items-center gap-2.5">
            <select className="field h-10 w-[150px] text-sm" value={w.kind} onChange={(e) => setW({ kind: e.target.value as WatchChannel["kind"] })} aria-label="Channel type">
              {WATCH_KINDS.map((k) => (
                <option key={k.kind} value={k.kind}>
                  {k.label}
                </option>
              ))}
            </select>
            <select className="field h-10 w-[150px] text-sm" value={w.number} onChange={(e) => setW({ number: Number(e.target.value) })} aria-label="Number">
              {Array.from({ length: w.kind === "dca" ? 24 : 16 }, (_, k) => k + 1).map((n) => (
                <option key={n} value={n}>
                  {n}
                  {name(w.kind, n) ? ` ${name(w.kind, n)}` : ""}
                </option>
              ))}
            </select>
            <span className="flex-1 text-sm font-extrabold text-muted">
              {st ? (
                <>
                  {st.muted ? <span className="text-coral-text">muted</span> : st.muted === false ? <span className="text-lime">on</span> : "?"}
                  {st.fader !== undefined && ` · ${st.fader === 0 ? "−∞" : `${levelToDb(st.fader).toFixed(1)} dB`}`}
                </>
              ) : (
                "not read from the desk"
              )}
            </span>
            <IconBtn icon="close" label="Remove" onClick={() => save({ watch: p.watch.filter((_, j) => j !== i) })} />
          </div>
        );
      })}
      <button type="button" onClick={() => save({ watch: [...p.watch, { kind: "fxReturn", number: 1 }] })} className="self-start rounded-xl border-2 border-dashed border-[#3A4256] px-3.5 py-2 text-sm font-black text-dim">
        + Return or DCA
      </button>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2 text-[15px] font-extrabold text-dim">
          Fade in <NumberField value={p.fadeIn} min={0} max={20} step={0.5} suffix="s" onCommit={(v) => save({ fadeIn: v })} label="Fade in" />
        </label>
        <label className="flex items-center gap-2 text-[15px] font-extrabold text-dim">
          Fade out <NumberField value={p.fadeOut} min={0} max={20} step={0.5} suffix="s" onCommit={(v) => save({ fadeOut: v })} label="Fade out" />
        </label>
      </div>
    </Card>
  );
}

function NumberField({ value, min, max, step, suffix, onCommit, label }: { value: number; min: number; max: number; step: number; suffix: string; onCommit: (v: number) => void; label: string }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const commit = () => {
    const n = Math.max(min, Math.min(max, Number(v)));
    if (Number.isFinite(n) && n !== value) onCommit(n);
    else setV(String(value));
  };
  return (
    <span className="inline-flex items-center gap-1">
      <input className="field h-10 w-[78px] px-2 text-right text-[15px]" type="number" min={min} max={max} step={step} value={v} aria-label={label} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
      <span className="text-sm font-extrabold text-muted">{suffix}</span>
    </span>
  );
}

// ---------------------------------------------------------------- import

interface Sources {
  local: { path: string; modified: number } | null;
  bridge: boolean;
  /** LiveStage apps on the show network (StageNet): their running order comes over the network, no bridge. */
  network?: { id: string; name: string; host: string; ip: string; show: string | null; version: string }[];
}
interface Report {
  added: string[];
  updated: string[];
  removed: string[];
  kept: number;
  showName: string;
  deleted?: string[];
}

export function ImportDialog({ onClose }: { onClose: () => void }) {
  const [src, setSrc] = useState<Sources | null>(null);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<Report | null>(null);
  const [path, setPath] = useState("");
  const show = useOp((s) => s.show);
  // Defaults follow the show: once imported top level only, it stays that way.
  const [topLevel, setTopLevel] = useState(() => !!show?.scenes.some((s) => s.aliases?.length));
  const [replace, setReplace] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    void cmd<Sources>("import.sources").then(setSrc, () => {});
  }, []);
  const run = async (args: Record<string, unknown>) => {
    setBusy(true);
    try {
      if (replace) {
        const dry = await cmd<Report>("import.livestage", { ...args, topLevel, replace, dryRun: true });
        if (dry.deleted?.length && !(await ask(`Delete ${dry.deleted.length} scene${dry.deleted.length === 1 ? "" : "s"} LiveStage no longer has (${dry.deleted.slice(0, 12).join(", ")}${dry.deleted.length > 12 ? "…" : ""}), with their cast and cues?`, { ok: "Delete and import" }))) return;
      }
      setReport(await cmd<Report>("import.livestage", { ...args, topLevel, replace }));
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[rgba(5,7,10,0.72)] p-6" onClick={onClose}>
      <div role="dialog" aria-label="Import scenes from LiveStage" className="flex w-full max-w-[560px] flex-col gap-4 rounded-[32px] border border-line2 bg-card p-7" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3">
          <span className="flex-1 text-[26px] font-black">Import from LiveStage</span>
          <button type="button" onClick={onClose} aria-label="Close" className="inline-flex size-12 items-center justify-center rounded-2xl bg-chip">
            <Icon name="close" stroke={2.8} />
          </button>
        </div>
        <span className="text-[15px] font-extrabold text-muted">Scenes keep their cast and cues; new scenes are added; scenes LiveStage no longer has are marked, not deleted (unless you tick below).</span>
        {!report && (
          <div className="flex flex-col gap-2 rounded-[18px] bg-well p-4">
            <label className="flex items-start gap-3 text-[15px] font-extrabold">
              <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-[#B8F25C]" checked={topLevel} onChange={(e) => setTopLevel(e.target.checked)} />
              <span>
                Top-level scenes only
                <span className="block text-[13px] text-muted">One scene per LiveStage group (1, 2, 3…), not 2.1, 2.2… LiveStage cues for any scene in a group still reach it.</span>
              </span>
            </label>
            <label className="flex items-start gap-3 text-[15px] font-extrabold">
              <input type="checkbox" className="mt-0.5 size-5 shrink-0 accent-[#B8F25C]" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
              <span>
                Replace: delete scenes LiveStage no longer has
                <span className="block text-[13px] text-muted">Asks first, with the list. The live scene is never deleted.</span>
              </span>
            </label>
          </div>
        )}
        {report ? (
          <div className="flex flex-col gap-2 rounded-[20px] bg-well p-5 text-base font-extrabold">
            <span className="text-xl font-black">“{report.showName}”</span>
            <span className="text-lime">{report.added.length} new scenes{report.added.length ? `: ${report.added.join(", ")}` : ""}</span>
            <span className="text-soft">
              {report.kept} kept{report.updated.length ? `, ${report.updated.length} renamed or renumbered` : ""}
            </span>
            {report.deleted?.length ? <span className="text-soft">Deleted (no longer in LiveStage): {report.deleted.length}</span> : report.removed.length > 0 && <span className="text-amber-text">Gone from LiveStage: {report.removed.join(", ")}</span>}
            <button type="button" onClick={onClose} className="mt-2 h-14 rounded-[18px] bg-text text-lg font-black text-ink">
              Done
            </button>
          </div>
        ) : (
          <>
            <SourceBtn disabled={busy || !src?.local} onClick={() => void run({ from: "local" })} title="This computer's LiveStage show" sub={src?.local ? `Saved ${new Date(src.local.modified).toLocaleString()}` : "No LiveStage show found on this computer"} />
            {src?.network?.map((p) => (
              <SourceBtn key={p.id} disabled={busy} onClick={() => void run({ from: "network", peer: p.id })} title={`LiveStage on ${p.name}`} sub={`On the show network · ${p.ip}${p.show ? ` · “${p.show}”` : ""} · asks the open app for its running order (read-only)`} />
            ))}
            {src?.bridge && <SourceBtn disabled={busy} onClick={() => void run({ from: "bridge" })} title="LiveStage while it runs (agent bridge)" sub="Asks the open app on this computer through its MCP server (read-only)" />}
            {src && !src.network?.length && !src.bridge && <span className="rounded-[18px] bg-well px-5 py-3 text-[13px] font-extrabold text-muted">No LiveStage on the show network right now. Open LiveStage (a version with the show network) on this computer or another one on the same network and it shows up here: no agent bridge needed. Or use its show file below.</span>}
            <SourceBtn disabled={busy} onClick={() => file.current?.click()} title="A show file…" sub="project.json, or show.json from a .slshow package" />
            <input
              ref={file}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void run({ from: "json", json: await f.text(), name: f.name });
              }}
            />
            <div className="flex gap-2">
              <input className="field flex-1 text-sm" placeholder="…or a path: /Volumes/USB/House of David.slshow" value={path} onChange={(e) => setPath(e.target.value)} />
              <button type="button" disabled={busy || !path.trim()} onClick={() => void run({ from: "file", path: path.trim() })} className="rounded-[14px] bg-chip px-4 text-[15px] font-black disabled:opacity-40">
                Import
              </button>
            </div>
            {busy && <span className="text-[15px] font-extrabold text-muted">Importing…</span>}
          </>
        )}
      </div>
    </div>
  );
}

function SourceBtn({ title, sub, onClick, disabled }: { title: string; sub: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className="flex items-center gap-4 rounded-[22px] border-2 border-line2 bg-well px-5 py-4 text-left disabled:opacity-45">
      <span className="inline-flex size-11 items-center justify-center rounded-[14px] bg-chip">
        <Icon name="import" />
      </span>
      <span className="flex flex-col">
        <span className="text-lg font-black">{title}</span>
        <span className="text-[13px] font-extrabold text-muted">{sub}</span>
      </span>
    </button>
  );
}
