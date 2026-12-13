// Cast photos (phone): pick a cast member, take their photo (or choose one from the camera roll), and it
// becomes their character's photo in StageMics. Served by StageMics on the show network at /photos; the QR
// code in Settings → General carries the key (#k=…), which this page sends with every request. That key can
// only set characters' photos. The photo is made small here (512 px square + 64 px thumbnail) before it goes.

import "./app.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Gender } from "../../server/model.ts";
import { characterPhoto } from "./lib/photo.ts";
import { Avatar, Icon, cx } from "./lib/ui.tsx";

interface CastChar {
  id: string;
  name: string;
  actor: string;
  mic: number | null;
  gender: Gender;
  palette: number;
  photo: string | null;
  thumb: string | null;
}

const KEY_STORE = "sound.castphotos.key";
const FILTER_STORE = "sound.castphotos.filter";
const POLL_MS = 8000;

/** The key from the QR code's #k=…, remembered so the page still works when opened again without it. */
function readKey(): string {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("k");
  try {
    if (fromHash) localStorage.setItem(KEY_STORE, fromHash);
    return fromHash || localStorage.getItem(KEY_STORE) || "";
  } catch {
    return fromHash || "";
  }
}

type Filter = "todo" | "done" | "all";
type Problem = { text: string; fatal: boolean } | null;

function App() {
  const key = useMemo(readKey, []);
  const [cast, setCast] = useState<CastChar[] | null>(null);
  const [show, setShow] = useState("");
  const [problem, setProblem] = useState<Problem>(key ? null : { text: "Scan the QR code in StageMics (Settings → General → Cast photos) to open this page.", fatal: true });
  const [filter, setFilterState] = useState<Filter>(() => {
    try {
      return (localStorage.getItem(FILTER_STORE) as Filter) || "todo";
    } catch {
      return "todo";
    }
  });
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!key) return;
    try {
      const r = await fetch("/api/castphotos", { headers: { "X-Photo-Key": key }, cache: "no-store" });
      const j = await r.json();
      if (!j.ok) return setProblem({ text: j.error, fatal: !!(j.badKey || j.off) });
      setCast(j.characters);
      setShow(j.show);
      setProblem(null);
    } catch {
      setProblem({ text: "Can't reach StageMics: is this phone on the show's Wi-Fi?", fatal: false });
    }
  }, [key]);

  useEffect(() => {
    void load();
    const t = setInterval(() => document.visibilityState === "visible" && void load(), POLL_MS);
    const vis = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", vis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", vis);
    };
  }, [load]);

  const setFilter = (f: Filter) => {
    setFilterState(f);
    try {
      localStorage.setItem(FILTER_STORE, f);
    } catch {
      /* private mode */
    }
  };

  // By mic number (the order the mic chart and the operator use), people without a mic last.
  const sorted = useMemo(() => [...(cast ?? [])].sort((a, b) => (a.mic ?? 999) - (b.mic ?? 999) || a.name.localeCompare(b.name)), [cast]);
  const done = sorted.filter((c) => c.photo).length;
  const total = sorted.length;
  const q = query.trim().toLowerCase();
  const shown = sorted.filter((c) => (filter === "all" || (filter === "done") === !!c.photo) && (!q || `${c.name} ${c.actor} ${c.mic ?? ""}`.toLowerCase().includes(q)));
  const open = sorted.find((c) => c.id === openId) ?? null;
  const nextTodo = (after: string | null) => {
    const i = sorted.findIndex((c) => c.id === after);
    return [...sorted.slice(i + 1), ...sorted.slice(0, Math.max(0, i))].find((c) => !c.photo && c.id !== after) ?? null;
  };

  const saved = (id: string, c: Partial<CastChar>) => setCast((all) => all?.map((x) => (x.id === id ? { ...x, ...c } : x)) ?? all);

  if (problem?.fatal) {
    return (
      <Shell>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
          <span className="inline-flex size-16 items-center justify-center rounded-3xl bg-card text-amber">
            <Icon name="camera" size={32} />
          </span>
          <p className="text-[19px] leading-snug font-black">{problem.text}</p>
          <button type="button" onClick={() => void load()} className="rounded-2xl bg-chip px-5 py-3 text-base font-black">
            Try again
          </button>
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      <header className="flex flex-col gap-3 px-[18px] pt-[22px] pb-3">
        <div className="flex items-center gap-2.5">
          <span className="flex-1 text-sm font-black tracking-[1.5px] text-muted">CAST PHOTOS</span>
          {show && <span className="max-w-[60%] truncate text-[13px] font-extrabold text-muted">{show}</span>}
        </div>
        <div className="flex items-end gap-3">
          <span className="text-[30px] leading-none font-black">
            {cast ? done : "…"} <span className="text-muted">of {cast ? total : "…"} done</span>
          </span>
          {cast && total > 0 && done === total && <span className="mb-0.5 rounded-full bg-lime px-2.5 py-0.5 text-[12px] font-black text-ink">ALL DONE</span>}
        </div>
        <div className="h-2.5 overflow-hidden rounded-full bg-well" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-label="Photos taken">
          <div className="h-full rounded-full bg-lime transition-[width] duration-500" style={{ width: total ? `${(done / total) * 100}%` : 0 }} />
        </div>
        <div className="flex rounded-full bg-well p-1" role="group" aria-label="Show">
          {(
            [
              ["todo", `To do · ${total - done}`],
              ["done", `Done · ${done}`],
              ["all", "Everyone"],
            ] as const
          ).map(([f, label]) => (
            <button key={f} type="button" onClick={() => setFilter(f)} aria-pressed={filter === f} className={cx("min-h-11 flex-1 rounded-full px-3 py-2 text-[15px]", filter === f ? "bg-lime font-black text-ink" : "font-extrabold text-dim")}>
              {label}
            </button>
          ))}
        </div>
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a name, actor or mic" aria-label="Find" className="field h-12 rounded-2xl px-4 text-[16px]" />
      </header>

      <main className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3.5 pt-1 pb-[max(18px,env(safe-area-inset-bottom))]">
        {problem && <div className="rounded-2xl bg-coral-bg px-4 py-3 text-sm font-extrabold text-coral-text">{problem.text}</div>}
        {!cast && !problem && <div className="py-10 text-center text-[15px] font-extrabold text-muted">Loading the cast…</div>}
        {cast && !shown.length && (
          <div className="py-10 text-center text-[16px] font-extrabold text-muted">
            {q ? "Nobody by that name." : filter === "todo" ? (total ? "Everyone has a photo." : "No characters in this show yet.") : filter === "done" ? "No photos yet." : "No characters in this show yet."}
          </div>
        )}
        {shown.map((c) => (
          <button key={c.id} type="button" onClick={() => setOpenId(c.id)} className="flex min-h-[76px] items-center gap-3 rounded-[22px] bg-card px-3 py-2.5 text-left active:scale-[0.99]">
            <Avatar c={c} size={56} ring={c.photo ? "#B8F25C" : undefined} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[18px] leading-tight font-black">{c.name}</span>
              <span className="truncate text-[14px] font-extrabold text-muted">{c.actor || "No actor yet"}</span>
            </span>
            <MicChip mic={c.mic} />
            <span className={cx("inline-flex size-9 shrink-0 items-center justify-center rounded-full", c.photo ? "bg-lime text-ink" : "bg-chip text-muted")} aria-label={c.photo ? "Has a photo" : "No photo yet"}>
              <Icon name={c.photo ? "check" : "camera"} size={18} stroke={2.6} />
            </span>
          </button>
        ))}
      </main>

      {open && (
        <PhotoSheet
          key={open.id}
          c={open}
          photoKey={key}
          next={nextTodo(open.id)}
          onClose={() => setOpenId(null)}
          onNext={(id) => setOpenId(id)}
          onSaved={(p) => {
            saved(open.id, p);
            void load();
          }}
        />
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto flex h-dvh max-w-[520px] flex-col bg-ink text-text">{children}</div>;
}

function MicChip({ mic, big }: { mic: number | null; big?: boolean }) {
  return (
    <span className={cx("inline-flex shrink-0 flex-col items-center justify-center rounded-2xl", big ? "h-16 min-w-16 px-3" : "h-12 min-w-12 px-2", mic === null ? "bg-chip text-ghost" : "bg-violet-bg text-violet-text")}>
      <span className="text-[10px] leading-none font-black tracking-[1px] opacity-80">MIC</span>
      <span className={cx("leading-none font-black", big ? "text-[28px]" : "text-[20px]")}>{mic ?? "–"}</span>
    </span>
  );
}

type Stage = { kind: "idle" } | { kind: "preview"; data: string; thumb: string } | { kind: "saving"; data: string } | { kind: "saved" } | { kind: "error"; text: string };

/** One cast member: their photo (or placeholder) big, take or choose one, check it, save it. */
function PhotoSheet({ c, photoKey, next, onClose, onNext, onSaved }: { c: CastChar; photoKey: string; next: CastChar | null; onClose: () => void; onNext: (id: string) => void; onSaved: (p: Partial<CastChar>) => void }) {
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const camera = useRef<HTMLInputElement>(null);
  const library = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  async function picked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // the same file can be picked again
    if (!file) return;
    try {
      const { data, thumb } = await characterPhoto(file);
      setStage({ kind: "preview", data, thumb });
    } catch (err) {
      setStage({ kind: "error", text: err instanceof Error ? err.message : String(err) });
    }
  }

  async function save(data: string, thumb: string) {
    setStage({ kind: "saving", data });
    try {
      const r = await fetch(`/api/castphotos/${encodeURIComponent(c.id)}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Photo-Key": photoKey }, body: JSON.stringify({ data, thumb }) });
      const j = await r.json().catch(() => ({ ok: false, error: `StageMics answered ${r.status}` }));
      if (!j.ok) throw new Error(j.error);
      onSaved({ photo: j.photo, thumb });
      setStage({ kind: "saved" });
    } catch (err) {
      setStage({ kind: "error", text: err instanceof Error && err.message !== "Failed to fetch" ? err.message : "Not saved: can't reach StageMics. Check the Wi-Fi and try again." });
    }
  }

  const preview = stage.kind === "preview" || stage.kind === "saving" ? stage.data : null;
  const busy = stage.kind === "saving";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-[rgba(5,7,10,0.78)]" onClick={() => !busy && onClose()}>
      <div role="dialog" aria-label={`Photo of ${c.name}`} className="flex max-h-dvh w-full max-w-[520px] flex-col gap-4 overflow-y-auto rounded-t-[30px] border-t border-line2 bg-panel px-[18px] pt-4 pb-[max(22px,env(safe-area-inset-bottom))]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3">
          <MicChip mic={c.mic} big />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[24px] leading-tight font-black">{c.name}</span>
            <span className="truncate text-[15px] font-extrabold text-muted">{c.actor || "No actor yet"}</span>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="inline-flex size-12 shrink-0 items-center justify-center rounded-2xl bg-card disabled:opacity-40">
            <Icon name="close" />
          </button>
        </div>

        <div className="relative mx-auto aspect-square w-full max-w-[340px] overflow-hidden rounded-[28px] bg-card">
          {preview ? (
            <img src={preview} alt="" className="h-full w-full object-cover" />
          ) : c.photo ? (
            <img src={`/photos/${c.photo}`} alt={`${c.name}'s photo`} className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <Avatar c={c} size={200} photoBase={null} />
            </div>
          )}
          {stage.kind === "saved" && (
            <span className="absolute top-3 left-3 inline-flex items-center gap-1.5 rounded-full bg-lime px-3 py-1.5 text-[14px] font-black text-ink">
              <Icon name="check" size={16} stroke={3} /> Saved
            </span>
          )}
          {busy && <span className="absolute inset-0 flex items-center justify-center bg-[rgba(11,13,18,0.55)] text-[18px] font-black">Saving…</span>}
        </div>

        {stage.kind === "error" && <div className="rounded-2xl bg-coral-bg px-4 py-3 text-[15px] font-extrabold text-coral-text">{stage.text}</div>}
        {stage.kind === "preview" && <span className="text-center text-[14px] font-extrabold text-muted">This is how it will look: a square, face near the middle.</span>}

        {/* The camera opens straight away on a phone (the back camera: you are photographing someone; flip it in the camera for a selfie). */}
        <input ref={camera} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => void picked(e)} />
        <input ref={library} type="file" accept="image/*" className="hidden" onChange={(e) => void picked(e)} />

        {stage.kind === "preview" || stage.kind === "saving" ? (
          <div className="grid grid-cols-[1fr_2fr] gap-2.5">
            <button type="button" disabled={busy} onClick={() => camera.current?.click()} className="h-16 rounded-[22px] bg-chip text-[18px] font-black disabled:opacity-40">
              Again
            </button>
            <button type="button" disabled={busy} onClick={() => stage.kind === "preview" && void save(stage.data, stage.thumb)} className="flex h-16 items-center justify-center gap-2 rounded-[22px] bg-lime text-[20px] font-black text-ink active:scale-[0.98] disabled:opacity-60">
              <Icon name="check" stroke={3} /> {c.photo ? "Replace photo" : "Use this photo"}
            </button>
          </div>
        ) : stage.kind === "saved" ? (
          <div className="flex flex-col gap-2.5">
            {next ? (
              <button type="button" onClick={() => onNext(next.id)} className="flex h-16 items-center justify-center gap-2 rounded-[22px] bg-lime px-4 text-[19px] font-black text-ink active:scale-[0.98]">
                <span className="truncate">Next: {next.name}</span>
                {next.mic !== null && <span className="shrink-0 opacity-70">· mic {next.mic}</span>}
                <Icon name="right" stroke={3} />
              </button>
            ) : (
              <div className="rounded-2xl bg-lime-card px-4 py-3 text-center text-[16px] font-black text-lime">Everyone has a photo now.</div>
            )}
            <button type="button" onClick={onClose} className="h-14 rounded-[20px] bg-chip text-[17px] font-black">
              Back to the list
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            <button type="button" onClick={() => camera.current?.click()} className="flex h-16 items-center justify-center gap-2.5 rounded-[22px] bg-lime text-[20px] font-black text-ink active:scale-[0.98]">
              <Icon name="camera" size={24} /> {c.photo ? "Retake photo" : "Take photo"}
            </button>
            <button type="button" onClick={() => library.current?.click()} className="h-14 rounded-[20px] bg-chip text-[17px] font-black">
              Choose from photos
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// A new QR code scanned into an open tab only changes the #k=…: start again with that key.
window.addEventListener("hashchange", () => location.reload());

createRoot(document.getElementById("root")!).render(<App />);
