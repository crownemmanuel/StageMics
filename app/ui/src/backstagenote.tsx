// Backstage notes (served by StageMics at /backstageNote on the show network): every scene in running order
// with the crew's note for it ("Collect Mary's pack after", "Quick change: Joseph's mic in the left wing"),
// who is in it and on which mic, and the live / next scene highlighted. Anyone on the show network can write
// a note; it is saved in the show (scene.note, a backstage command) and every open page sees it at once.
// docs/APP.md, "Backstage notes".

import "./app.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { BackstageView } from "../../server/model.ts";
import { stageCmd, useStageLive } from "./lib/stageFeed.ts";
import { Avatar, Icon, cx } from "./lib/ui.tsx";

type Filter = "all" | "notes";
const FILTER_KEY = "backstagenote.filter";
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

function Page() {
  const live = useStageLive();
  const view = live?.view ?? null;
  const [filter, setFilter] = useState<Filter>(() => (store.get(FILTER_KEY) === "notes" ? "notes" : "all"));
  const pick = (f: Filter) => {
    setFilter(f);
    store.set(FILTER_KEY, f);
  };
  const lineup = view?.lineup ?? [];
  const shown = filter === "notes" ? lineup.filter((s) => s.note.trim() || s.id === view?.activeSceneId) : lineup;
  const withNotes = lineup.filter((s) => s.note.trim()).length;

  // Open on the live scene (else the next one), and follow the show when another scene goes live.
  const focus = view?.activeSceneId ?? view?.nextSceneId ?? null;
  const jumped = useRef<string | null>(null);
  useEffect(() => {
    if (!focus || jumped.current === focus) return;
    const el = document.querySelector(`[data-scene="${CSS.escape(focus)}"]`);
    if (!el) return;
    const first = jumped.current === null;
    jumped.current = focus;
    el.scrollIntoView({ block: "start", behavior: first ? "auto" : "smooth" });
  }, [focus, shown.length]);

  return (
    <div className="min-h-dvh bg-ink text-text">
      <header className="sticky top-0 z-20 flex flex-wrap items-center gap-x-4 gap-y-2.5 border-b border-line bg-ink/95 px-4 pt-[max(12px,env(safe-area-inset-top))] pb-3 backdrop-blur sm:px-6">
        <span className="inline-flex size-10 items-center justify-center rounded-xl bg-lime text-ink">
          <Icon name="flag" size={20} stroke={2.6} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-[19px] leading-tight font-black">Backstage notes</span>
          <span className="truncate text-[13px] font-extrabold text-muted">{view ? view.showName : "Connecting to StageMics…"}</span>
        </span>
        <nav className="flex w-full gap-1.5 sm:w-auto" aria-label="Which scenes">
          {(["all", "notes"] as const).map((f) => (
            <button key={f} type="button" onClick={() => pick(f)} aria-current={filter === f ? "page" : undefined} className={cx("min-h-10 rounded-full px-4 py-2 text-[14px] font-black", filter === f ? "bg-sel text-text" : "text-muted")}>
              {f === "all" ? "All scenes" : `With notes${withNotes ? ` (${withNotes})` : ""}`}
            </button>
          ))}
        </nav>
      </header>
      <main className="mx-auto flex w-full max-w-[860px] flex-col gap-3 px-3 pt-4 pb-24 sm:px-6">
        {!view ? (
          <p className="py-16 text-center font-extrabold text-muted">Connecting to StageMics…</p>
        ) : !lineup.length ? (
          <p className="py-16 text-center font-extrabold text-muted">No scenes yet. Import them from LiveStage on the operator screen.</p>
        ) : !shown.length ? (
          <p className="py-16 text-center font-extrabold text-muted">No notes yet. Pick All scenes to write one.</p>
        ) : (
          shown.map((s) => <SceneNote key={s.id} view={view} scene={s} />)
        )}
      </main>
      {view && focus && (
        <button
          type="button"
          onClick={() => document.querySelector(`[data-scene="${CSS.escape(focus)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" })}
          className="fixed right-4 bottom-[max(16px,env(safe-area-inset-bottom))] z-20 inline-flex min-h-12 items-center gap-2 rounded-full border border-line2 bg-card px-5 text-[15px] font-black shadow-2xl"
        >
          <span className={cx("size-2.5 rounded-full", view.activeSceneId ? "bg-lime" : "bg-[#8FE3F5]")} />
          {view.activeSceneId ? "Live scene" : "Next scene"}
        </button>
      )}
    </div>
  );
}

type Saving = "idle" | "saving" | "saved" | "error";

function SceneNote({ view, scene }: { view: BackstageView; scene: NonNullable<BackstageView["lineup"]>[number] }) {
  const isLive = scene.id === view.activeSceneId;
  const isNext = scene.id === view.nextSceneId;
  const cast = useMemo(() => {
    const vs = view.scenes.find((x) => x.id === scene.id);
    if (!vs) return [];
    return vs.cast.map((id) => ({ c: view.characters.find((c) => c.id === id), mic: vs.mics[id] ?? null })).filter((x) => x.c);
  }, [view, scene.id]);

  // The text box follows the show until someone types in it; their text wins until it is saved.
  const [text, setText] = useState(scene.note);
  const [dirty, setDirty] = useState(false);
  const [state, setState] = useState<Saving>("idle");
  const [err, setErr] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!dirty) setText(scene.note);
  }, [scene.note, dirty]);
  useEffect(() => {
    const t = box.current;
    if (!t) return;
    t.style.height = "auto";
    t.style.height = `${Math.max(56, t.scrollHeight)}px`;
  }, [text]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const save = async (value: string) => {
    clearTimeout(timer.current);
    setState("saving");
    try {
      await stageCmd("scene.note", { scene: scene.id, text: value });
      setState("saved");
      setErr("");
      setDirty(false);
    } catch (e) {
      setState("error");
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  const change = (v: string) => {
    setText(v);
    setDirty(true);
    setState("idle");
    clearTimeout(timer.current);
    // Saved a moment after typing stops too, so a phone put away mid-sentence still keeps it.
    timer.current = setTimeout(() => void save(v), 1200);
  };

  return (
    <section
      data-scene={scene.id}
      aria-label={`Scene ${scene.code} ${scene.name}`}
      className={cx("flex scroll-mt-[136px] sm:scroll-mt-[96px] flex-col gap-3 rounded-[22px] border-2 p-4", isLive ? "border-lime bg-[#1E2A16]" : isNext ? "border-[#2A5560] bg-card" : "border-line bg-card")}
    >
      <div className="flex items-start gap-3">
        <span className={cx("inline-flex h-10 min-w-11 flex-none items-center justify-center rounded-xl px-2 text-[15px] font-black", isLive ? "bg-lime text-ink" : "bg-chip")}>{scene.code}</span>
        <h2 className={cx("min-w-0 flex-1 pt-1.5 text-[19px] leading-tight font-black", isLive && "text-lime")}>{scene.name}</h2>
        {isLive && <span className="mt-1 rounded-full bg-lime px-2.5 py-1 text-xs font-black text-ink">LIVE</span>}
        {isNext && <span className="mt-1 rounded-full bg-[#10303A] px-2.5 py-1 text-xs font-black text-[#8FE3F5]">NEXT</span>}
      </div>
      {cast.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Cast and mics">
          {cast.map(({ c, mic }) => (
            <li key={c!.id} className="inline-flex items-center gap-1.5 rounded-full bg-well py-1 pr-2.5 pl-1">
              <Avatar c={c!} size={24} />
              <span className="text-[13px] font-extrabold">{c!.name}</span>
              <span className="text-[12px] font-black text-muted">{mic ? `MIC ${mic}` : "no mic"}</span>
            </li>
          ))}
        </ul>
      )}
      <label className="flex flex-col gap-1.5">
        <span className="sr-only">Note for scene {scene.code}</span>
        <textarea
          ref={box}
          value={text}
          rows={2}
          maxLength={4000}
          onChange={(e) => change(e.target.value)}
          onBlur={() => dirty && void save(text)}
          placeholder="Add a note for this scene…"
          className="w-full resize-none rounded-2xl border-2 border-transparent bg-well px-3.5 py-3 text-[16px] leading-snug font-bold text-text outline-none placeholder:text-ghost focus:border-lime"
        />
      </label>
      {(state !== "idle" || dirty) && (
        <span role={state === "error" ? "alert" : "status"} className={cx("-mt-1 text-[13px] font-extrabold", state === "error" ? "text-coral-text" : state === "saved" ? "text-lime" : "text-muted")}>
          {state === "saving" ? "Saving…" : state === "saved" ? "Saved" : state === "error" ? `Not saved: ${err}` : "Typing…"}
        </span>
      )}
    </section>
  );
}

createRoot(document.getElementById("root")!).render(<Page />);
