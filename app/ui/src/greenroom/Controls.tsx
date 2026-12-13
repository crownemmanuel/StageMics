// How the green room TV looks: layout, background, what to show, with a live preview. The same panel on the
// operator's Settings page and on the stage manager's mic chart page (show network); each passes its own way
// of sending greenroom.set. Changes reach every green room screen at once (the backstage feed).

import { useState } from "react";
import type { BackstageView, GreenroomSettings } from "../../../server/model.ts";
import { cx } from "../lib/ui.tsx";
import { GreenroomDisplay } from "./Display.tsx";

const LAYOUTS: { id: GreenroomSettings["layout"]; label: string; hint: string }[] = [
  { id: "lower", label: "Lower third", hint: "A band along the bottom: on stage left, next right; a long cast scrolls" },
  { id: "lowerAll", label: "Lower, all names", hint: "A band along the bottom, a bit taller: everyone in both scenes at once, no scrolling" },
  { id: "half", label: "Half", hint: "A panel down the right side: on stage above, next below" },
  { id: "full", label: "Full screen", hint: "The whole screen, big cards" },
];
const COLOURS: { hex: string; name: string }[] = [
  { hex: "#0B0D12", name: "Dark" },
  { hex: "#000000", name: "Black" },
  { hex: "#008000", name: "Green (key)" },
  { hex: "#0047BB", name: "Blue (key)" },
  { hex: "#FFFFFF", name: "White" },
];
const TOGGLES: { k: "showNext" | "showNextCast" | "showMics" | "showPhotos" | "showActors"; label: string }[] = [
  { k: "showNext", label: "Show the next scene" },
  { k: "showNextCast", label: "Who is in the next scene" },
  { k: "showMics", label: "Mic numbers" },
  { k: "showPhotos", label: "Photos" },
  { k: "showActors", label: "Actor names (character small underneath)" },
];

export function GreenroomControls({ view, set, link, disabled }: { view: BackstageView | null; set: (patch: Partial<GreenroomSettings>) => Promise<unknown>; link?: string | null; disabled?: boolean }) {
  const g = view?.greenroom;
  const [err, setErr] = useState<string | null>(null);
  const send = (patch: Partial<GreenroomSettings>) => {
    setErr(null);
    set(patch).catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  };
  if (!g || !view) return <p className="text-sm font-extrabold text-muted">Connecting to StageMics…</p>;
  const off = !!disabled;
  return (
    <div className="flex flex-col gap-5">
      <div className="aspect-video w-full overflow-hidden rounded-2xl border border-line2">
        <GreenroomDisplay view={view} className="h-full w-full" />
      </div>
      {link && (
        <div className="flex flex-col gap-1">
          <span className="text-[13px] font-extrabold text-muted">Open on the green room TV (any browser on the show network)</span>
          <a href={link} target="_blank" rel="noreferrer" className="self-start rounded-xl bg-well px-3 py-2 text-sm font-extrabold break-all text-lime select-all">
            {link}
          </a>
        </div>
      )}
      <fieldset className="flex flex-col gap-2" disabled={off}>
        <legend className="mb-2 text-[13px] font-extrabold tracking-[1.2px] text-muted uppercase">Layout</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {LAYOUTS.map((l) => (
            <button key={l.id} type="button" onClick={() => send({ layout: l.id })} aria-pressed={g.layout === l.id} title={l.hint} className={cx("flex min-h-14 flex-col items-center justify-center gap-1 rounded-2xl border-2 px-2 py-2 text-[15px] font-black", g.layout === l.id ? "border-lime bg-lime-card text-lime" : "border-line2 text-soft")}>
              <LayoutIcon id={l.id} on={g.layout === l.id} />
              {l.label}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-2" disabled={off}>
        <legend className="mb-2 text-[13px] font-extrabold tracking-[1.2px] text-muted uppercase">Background</legend>
        {g.layout === "full" && <span className="text-[13px] font-extrabold text-muted">Full screen is always dark; this colour is behind the lower thirds and Half.</span>}
        <div className="flex flex-wrap items-center gap-2">
          {COLOURS.map((c) => (
            <button key={c.hex} type="button" onClick={() => send({ background: c.hex })} aria-pressed={g.background === c.hex} className={cx("flex min-h-11 items-center gap-2 rounded-full border-2 py-1.5 pr-3.5 pl-1.5 text-[14px] font-black", g.background === c.hex ? "border-lime text-text" : "border-line2 text-soft")}>
              <span className="size-7 rounded-full border border-line2" style={{ background: c.hex }} />
              {c.name}
            </button>
          ))}
          <label className="flex min-h-11 items-center gap-2 rounded-full border-2 border-line2 py-1.5 pr-3.5 pl-1.5 text-[14px] font-black text-soft">
            <input type="color" value={g.background} onChange={(e) => send({ background: e.target.value })} className="size-7 cursor-pointer rounded-full border-0 bg-transparent p-0" aria-label="Any colour" />
            {COLOURS.some((c) => c.hex === g.background) ? "Other…" : g.background}
          </label>
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1" disabled={off}>
        <legend className="mb-2 text-[13px] font-extrabold tracking-[1.2px] text-muted uppercase">Show</legend>
        {TOGGLES.map((t) => {
          const dim = t.k === "showNextCast" && !g.showNext;
          return (
            <label key={t.k} className={cx("flex min-h-12 cursor-pointer items-center gap-3 rounded-xl px-2 text-[16px] font-extrabold", dim && "opacity-40")}>
              <input type="checkbox" className="size-6 accent-[#B8F25C]" checked={g[t.k]} disabled={dim} onChange={(e) => send({ [t.k]: e.target.checked })} />
              {t.label}
            </label>
          );
        })}
      </fieldset>
      {err && <p className="rounded-xl bg-coral-bg px-3 py-2 text-sm font-extrabold text-coral-text">{err}</p>}
    </div>
  );
}

function LayoutIcon({ id, on }: { id: GreenroomSettings["layout"]; on: boolean }) {
  const c = on ? "#B8F25C" : "#7C8597";
  return (
    <svg width="44" height="26" viewBox="0 0 44 26" aria-hidden>
      <rect x="1" y="1" width="42" height="24" rx="4" fill="none" stroke={c} strokeWidth="2" />
      {id === "lower" && <rect x="3" y="18" width="38" height="5" rx="1.5" fill={c} />}
      {id === "lowerAll" && (
        <>
          <rect x="3" y="15" width="38" height="8" rx="1.5" fill={c} />
          {[5, 11, 17, 25, 31, 37].map((x) => <rect key={x} x={x} y={17} width="4" height="1.6" rx="0.8" fill="#0B0D12" />)}
          {[5, 11, 25, 31].map((x) => <rect key={x} x={x} y={20} width="4" height="1.6" rx="0.8" fill="#0B0D12" />)}
        </>
      )}
      {id === "half" && <rect x="27" y="3" width="14" height="20" rx="1.5" fill={c} />}
      {id === "full" && <rect x="3" y="3" width="38" height="20" rx="1.5" fill={c} />}
    </svg>
  );
}
