// The green room TV picture: the scene on stage and the one after it, with who is in them. One component for
// the TV page (greenroom.html) and for the live preview next to the stage manager's controls, so both always
// look the same. Everything is sized from the box it is drawn in, so it fits any screen (a TV, a projector,
// a portrait monitor, a small preview).

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { BackstageView, GreenroomScene } from "../../../server/model.ts";
import { Avatar, cx } from "../lib/ui.tsx";

type Chars = BackstageView["characters"];
type Green = NonNullable<BackstageView["greenroom"]>;

/** Size of an element, kept up to date. */
function useBox<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  return [ref, box] as const;
}

/**
 * Content that scrolls by itself, slowly and in a loop, only when it does not fit (a long cast). Short
 * content stays still.
 */
function Scroller({ axis, speed, gap, className, children }: { axis: "x" | "y"; speed: number; gap: number; className?: string; children: ReactNode }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [dist, setDist] = useState(0);
  useLayoutEffect(() => {
    const o = outer.current;
    const i = inner.current;
    if (!o || !i) return;
    const measure = () => {
      const size = axis === "x" ? i.scrollWidth : i.scrollHeight;
      const room = axis === "x" ? o.clientWidth : o.clientHeight;
      setDist(size > room + 1 ? size + gap : 0);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(o);
    ro.observe(i);
    measure();
    return () => ro.disconnect();
  }, [axis, gap, children]);
  const moving = dist > 0;
  const flex = axis === "x" ? "flex-row" : "flex-col";
  return (
    <div ref={outer} className={cx("min-h-0 min-w-0 overflow-hidden", className)}>
      <div
        className={cx("flex", flex, axis === "x" ? "w-max" : "w-full")}
        style={moving ? { gap, animation: `gr-${axis} ${dist / speed}s linear infinite`, ["--gr-dist" as string]: `${dist}px` } : undefined}
      >
        <div ref={inner} className={cx("flex shrink-0", flex, axis === "y" && "w-full")} style={{ gap }}>
          {children}
        </div>
        {moving && (
          <div aria-hidden className={cx("flex shrink-0", flex, axis === "y" && "w-full")} style={{ gap }}>
            {children}
          </div>
        )}
      </div>
    </div>
  );
}

// Nothing on this picture may be green (or translucent over the background): a green background is keyed
// out by the video system and would take green with it. Accents are amber; panels are solid.
/**
 * A column of people sized to fill its space: bigger when there are few (readable from across the room),
 * smaller when there are many so they all fit; it only scrolls if they do not fit even at `min`. `k` is the scale it settles on.
 */
function FitList({ u, max, min = 1, count, cols: colsWanted, stretch, children }: { u: number; max: number; min?: number; count: number; cols?: number; stretch?: boolean; children: (k: number) => ReactNode }) {
  // More than six people: two columns, so each can be about twice as big (unless the caller says).
  const cols = colsWanted ?? (count > 6 ? 2 : 1);
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [k, setK] = useState(1);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const tries = useRef(0);
  const shrunk = useRef(false);
  useLayoutEffect(() => {
    const o = outer.current;
    if (!o) return;
    const ro = new ResizeObserver(() => setBox({ w: o.clientWidth, h: o.clientHeight }));
    ro.observe(o);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    tries.current = 0;
    shrunk.current = false;
  }, [box, count, u, max, min, cols]);
  // Grow to fill the height (the list grows about in step with k), then step down while anything sticks
  // out: past the bottom, or a word too long to wrap. Once it has stepped down it does not grow again until
  // the screen or the cast changes, so it cannot flicker. At most 14 steps.
  useLayoutEffect(() => {
    const i = inner.current;
    if (!i || !box.h || !box.w || !i.scrollHeight || tries.current >= 14) return;
    const tooWide = [...i.querySelectorAll<HTMLElement>("[data-fit]")].some((e) => e.scrollWidth > e.clientWidth + 1);
    const tooTall = i.scrollHeight > box.h + 1;
    let next = k;
    if (tooWide || tooTall) {
      if (k > min) {
        // Too tall: jump close to the size that fits, then fine steps; too wide: small steps.
        next = Math.max(min, k * (tooTall ? Math.min(0.95, (box.h / i.scrollHeight) * 0.99) : 0.92));
        shrunk.current = true;
      }
    } else if (!shrunk.current) {
      next = Math.min(max, (k * box.h) / i.scrollHeight) * 0.98;
      if (next < k * 1.02) next = k;
    }
    if (next !== k) {
      tries.current++;
      setK(next);
    }
  }, [box, count, u, max, min, k]);
  const gap = 1.2 * u * k;
  const list = (
    <div ref={inner} className={cx("grid w-full items-start", stretch ? "justify-items-stretch" : "justify-items-start")} style={{ gap, gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {children(k)}
    </div>
  );
  const over = k <= min + 0.001 && inner.current && box.h && inner.current.scrollHeight > box.h + 1;
  return (
    <div ref={outer} className="min-h-0 min-w-0 flex-1 overflow-hidden">
      {over ? (
        <Scroller axis="y" speed={2.2 * u} gap={gap} className="h-full">
          {list}
        </Scroller>
      ) : (
        list
      )}
    </div>
  );
}

const ACCENT = "#FFB547";
const PANEL = "#0B0D12";
/** Avatar colours that are green or teal swap for a neighbour that is not. */
const NOT_GREEN: Record<number, number> = { 4: 0, 6: 5, 7: 2, 11: 9 };

function Label({ next, u, strong = !next }: { next?: boolean; u: number; strong?: boolean }) {
  return (
    <span className="self-start rounded-full font-black tracking-[0.12em] whitespace-nowrap" style={{ background: strong ? ACCENT : "#2A303D", color: strong ? "#0B0D12" : "#FFFFFF", fontSize: 2.1 * u, padding: `${0.5 * u}px ${1.4 * u}px` }}>
      {next ? "UP NEXT" : "ON STAGE NOW"}
    </span>
  );
}

function Title({ sc, u, size, oneLine }: { sc: GreenroomScene; u: number; size: number; oneLine?: boolean }) {
  return (
    <div className={cx("min-w-0 font-black leading-[1.08] text-white", oneLine ? "truncate" : "line-clamp-2")} style={{ fontSize: size * u }}>
      <span style={{ color: "#7C8597" }}>{sc.code}</span> {sc.name}
    </div>
  );
}

function Mic({ n, u, size }: { n: number | null; u: number; size: number }) {
  if (n == null) return null;
  return (
    <span className="inline-flex shrink-0 items-center rounded-full font-black whitespace-nowrap" style={{ background: "#1C2130", color: ACCENT, fontSize: size * u, padding: `${0.2 * u}px ${0.9 * u}px`, gap: 0.4 * u }}>
      <span style={{ fontSize: size * 0.62 * u, color: "#9AA3B5" }}>MIC</span>
      {n}
    </span>
  );
}

function Face({ c, u, size, photos }: { c: Chars[number]; u: number; size: number; photos: boolean }) {
  const palette = NOT_GREEN[c.palette % 12] ?? c.palette;
  return <Avatar c={{ ...c, palette, ...(photos ? {} : { photo: null, thumb: null }) }} size={Math.max(8, Math.round(size * u))} />;
}

/**
 * The big name and the small line under it. With "Actor names" on, the actor is the big name and the character
 * the small line; a character nobody has been cast in yet keeps its own name. Off: the character, then the actor.
 */
function names(c: Chars[number], g: Green): { main: string; sub: string } {
  const actor = c.actor?.trim() ?? "";
  if (g.showActors) return actor ? { main: actor, sub: c.name } : { main: c.name, sub: "" };
  return { main: c.name, sub: actor };
}

/** A cast member on one line (lower third, half). */
function Chip({ c, mic, g, u, scale = 1, row }: { c: Chars[number]; mic: number | null; g: Green; u: number; scale?: number; row?: boolean }) {
  // row: one person per line (the half panel), as wide as the panel, a long name wrapping onto two lines.
  const n = names(c, g);
  return (
    <span className={cx("inline-flex shrink-0 items-center rounded-full", row ? "max-w-full" : "whitespace-nowrap")} style={{ background: "#1A1E28", borderRadius: row ? 3 * u * scale : undefined, gap: 0.9 * u * scale, padding: `${0.35 * u * scale}px ${1.2 * u * scale}px ${0.35 * u * scale}px ${0.35 * u * scale}px` }}>
      <Face c={c} u={u} size={4.4 * scale} photos={g.showPhotos} />
      <span className="flex min-w-0 flex-col leading-tight" data-fit={row ? "" : undefined}>
        <span className="font-black text-white" style={{ fontSize: 2.6 * u * scale }}>{n.main}</span>
        {/* The actor under the character only when there is room; the character under the actor always (it says who they play). */}
        {n.sub && (g.showActors || scale > 1.1) && <span className="font-extrabold" style={{ fontSize: 1.7 * u * scale, color: "#9AA3B5" }}>{n.sub}</span>}
      </span>
      {g.showMics && <Mic n={mic} u={u} size={2.2 * scale} />}
    </span>
  );
}

/** A cast member as a card (full screen). */
function Card({ c, mic, g, u, scale = 1 }: { c: Chars[number]; mic: number | null; g: Green; u: number; scale?: number }) {
  const s = scale;
  const n = names(c, g);
  return (
    <div className="flex w-full min-w-0 items-center" style={{ background: "#141821", border: "1px solid #232938", borderRadius: 2.2 * u * s, gap: 1.6 * u * s, padding: 1.3 * u * s }}>
      <Face c={c} u={u} size={9 * s} photos={g.showPhotos} />
      <div className="flex min-w-0 flex-1 flex-col" style={{ gap: 0.3 * u * s }} data-fit="">
        <span className="font-black leading-tight text-white" style={{ fontSize: 3.2 * u * s }}>{n.main}</span>
        {n.sub && <span className="font-extrabold leading-tight" style={{ fontSize: 2.1 * u * s, color: "#9AA3B5" }}>{n.sub}</span>}
      </div>
      {g.showMics && mic != null && (
        <span className="flex shrink-0 flex-col items-center font-black leading-none" style={{ border: `${Math.max(2, 0.3 * u * s)}px solid ${ACCENT}`, color: ACCENT, borderRadius: 1.2 * u * s, padding: `${0.7 * u * s}px ${1.3 * u * s}px` }}>
          <span style={{ fontSize: 1.4 * u * s, letterSpacing: "0.1em" }}>MIC</span>
          <span style={{ fontSize: 4.6 * u * s }}>{mic}</span>
        </span>
      )}
    </div>
  );
}

/**
 * A cast member sized in em (lower third, all names): the band picks one font size for every name, so the
 * whole chip grows and shrinks with it.
 */
function EmChip({ c, mic, g }: { c: Chars[number]; mic: number | null; g: Green }) {
  const n = names(c, g);
  return (
    <span className="inline-flex shrink-0 items-center rounded-full whitespace-nowrap" style={{ background: "#1A1E28", gap: "0.4em", padding: "0.16em 0.6em 0.16em 0.16em" }}>
      {/* Avatar is sized in px: let its box follow the em size here instead. */}
      <span className="block shrink-0 [&>span]:size-full!" style={{ width: "1.7em", height: "1.7em" }}>
        <Face c={c} u={1} size={8} photos={g.showPhotos} />
      </span>
      {g.showActors && n.sub ? (
        <span className="flex flex-col leading-none">
          <span className="font-black text-white">{n.main}</span>
          <span className="font-extrabold" style={{ fontSize: "0.55em", color: "#9AA3B5", marginTop: "0.15em" }}>{n.sub}</span>
        </span>
      ) : (
        <span className="font-black leading-none text-white">{n.main}</span>
      )}
      {g.showMics && mic != null && (
        <span className="inline-flex items-baseline rounded-full font-black leading-none" style={{ background: "#1C2130", color: ACCENT, fontSize: "0.86em", padding: "0.22em 0.55em", gap: "0.3em" }}>
          <span style={{ fontSize: "0.66em", color: "#9AA3B5" }}>MIC</span>
          {mic}
        </span>
      )}
    </span>
  );
}

/**
 * Lower third with every name at once: the scene on stage and the next one side by side (stacked on a
 * portrait screen), each cast wrapped onto as many lines as it needs. One font size for both casts, the
 * largest at which everyone fits, found by trying sizes on the real layout before it is drawn. The side with
 * more people gets more of the width. Only a cast too big even at the smallest size scrolls (slowly, up).
 */
function AllBand({ g, chars, u, portrait, box }: { g: Green; chars: Map<string, Chars[number]>; u: number; portrait: boolean; box: { w: number; h: number } }) {
  const ref = useRef<HTMLDivElement>(null);
  const sides = [
    { sc: g.now, next: false, withCast: true },
    ...(g.showNext ? [{ sc: g.next, next: true, withCast: g.showNextCast }] : []),
  ].map((x) => ({ ...x, cast: x.sc && x.withCast ? castOf(x.sc, chars) : [] }));
  const min = Math.max(7, 0.9 * u);
  const max = 4.2 * u;
  const [font, setFont] = useState(max);
  // Anything that changes how much room the names need.
  const key = JSON.stringify([sides.map((x) => [x.sc?.id, x.cast.map((p) => [p.c.name, p.c.actor, p.mic])]), g.showMics, g.showPhotos, g.showActors, portrait, box.w, box.h]);
  const [fontsReady, setFontsReady] = useState(0);
  useEffect(() => {
    let live = true;
    void document.fonts?.ready.then(() => live && setFontsReady((n) => n + 1));
    return () => {
      live = false;
    };
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const boxes = [...el.querySelectorAll<HTMLElement>("[data-fitbox]")];
    if (!boxes.length) return;
    const fits = (px: number) => {
      for (const b of boxes) b.style.fontSize = `${px}px`;
      return boxes.every((b) => {
        const c = b.querySelector<HTMLElement>("[data-fitcontent]");
        return !c || (c.offsetHeight <= b.clientHeight + 1 && c.scrollWidth <= c.clientWidth + 1);
      });
    };
    let best = min;
    if (fits(max)) best = max;
    else {
      let lo = min;
      let hi = max;
      for (let i = 0; i < 12 && hi - lo > 0.25; i++) {
        const mid = (lo + hi) / 2;
        if (fits(mid)) lo = mid;
        else hi = mid;
      }
      best = lo;
    }
    best = Math.floor(best * 4) / 4;
    for (const b of boxes) b.style.fontSize = `${best}px`;
    setFont(best);
  }, [key, min, max, fontsReady]);

  const rule = `${Math.max(2, 0.45 * u)}px solid ${ACCENT}`;
  // A third of the screen (a little more stacked on a portrait screen, where the two scenes share it).
  const height = portrait ? Math.min(box.h * 0.5, (g.showNext ? 64 : 36) * u) : Math.min(box.h * 0.42, 33 * u);
  return (
    <div ref={ref} className={cx("absolute inset-x-0 bottom-0 flex", portrait && "flex-col")} style={{ height, padding: `${1.6 * u}px ${2.6 * u}px`, gap: 2.4 * u, background: PANEL, borderTop: rule }}>
      {sides.map((x, i) => (
        <Fragment key={x.next ? "next" : "now"}>
          {i > 0 && <span className={cx("shrink-0 self-stretch", portrait ? "h-px" : "w-px")} style={{ background: "#2A303D" }} />}
          <div className="flex min-h-0 min-w-0 flex-col" style={{ gap: 1 * u, flex: x.withCast ? `${Math.max(8, x.cast.length)} 1 0` : "0 0 auto" }}>
            {/* The scene name goes under the label only when the side leaves it too little room beside it. */}
            <div className="flex min-w-0 shrink-0 flex-wrap items-center" style={{ gap: `${0.6 * u}px ${1.4 * u}px` }}>
              <Label next={x.next} u={u} />
              {x.sc ? (
                <div className="min-w-0" style={{ flex: "1 1 0", minWidth: Math.min(24 * u, box.w * 0.2) }}>
                  <Title sc={x.sc} u={u} size={3.6} oneLine />
                </div>
              ) : <Empty u={u} text={x.next ? "End of the show" : "Between scenes"} />}
            </div>
            {x.sc && x.withCast && (x.cast.length ? (
              <div data-fitbox="" className="flex min-h-0 min-w-0 flex-1 flex-col" style={{ fontSize: font }}>
                <Scroller axis="y" speed={2.2 * u} gap={0.4 * font} className="h-full">
                  <div data-fitcontent="" className="flex w-full flex-wrap content-start items-center" style={{ gap: "0.4em 0.45em" }}>
                    {x.cast.map(({ c, mic }) => <EmChip key={c.id} c={c} mic={mic} g={g} />)}
                  </div>
                </Scroller>
              </div>
            ) : <Empty u={u} text="No cast" />)}
          </div>
        </Fragment>
      ))}
    </div>
  );
}

function castOf(sc: GreenroomScene, chars: Map<string, Chars[number]>) {
  return sc.cast.map((x) => ({ c: chars.get(x.id), mic: x.mic })).filter((x): x is { c: Chars[number]; mic: number | null } => !!x.c);
}

function Empty({ u, text }: { u: number; text: string }) {
  return <div className="font-extrabold" style={{ fontSize: 2.6 * u, color: "#7C8597" }}>{text}</div>;
}

/** One side of the lower third or the half band. */
function Side({ sc, next, g, chars, u, half, grow = 1, noCast }: { sc: GreenroomScene | null; next?: boolean; g: Green; chars: Map<string, Chars[number]>; u: number; half: boolean; grow?: number; noCast?: boolean }) {
  const cast = sc ? castOf(sc, chars) : [];
  const withCast = !noCast && (!next || g.showNextCast);
  return (
    <div className="flex min-h-0 min-w-0 flex-col" style={{ gap: (half ? 1.6 : 1) * u, flex: withCast ? `${grow} 1 0` : "0 0 auto" }}>
      <Label next={next} u={u} />
      {sc ? <Title sc={sc} u={u} size={half ? 6 : 4.6} oneLine={!half} /> : <Empty u={u} text={next ? "End of the show" : "Between scenes"} />}
      {sc && withCast && (
        cast.length ? (
          half ? (
            <FitList u={u} max={3.2} min={0.4} count={cast.length}>
              {(k) => cast.map(({ c, mic }) => <Chip key={c.id} c={c} mic={mic} g={g} u={u} scale={1.35 * k} row />)}
            </FitList>
          ) : (
            <Scroller axis="x" speed={5 * u} gap={1.2 * u}>
              {cast.map(({ c, mic }) => <Chip key={c.id} c={c} mic={mic} g={g} u={u} />)}
            </Scroller>
          )
        ) : (
          <Empty u={u} text="No cast" />
        )
      )}
    </div>
  );
}

export function GreenroomDisplay({ view, className }: { view: BackstageView; className?: string }) {
  const g = view.greenroom;
  const [ref, box] = useBox<HTMLDivElement>();
  // One unit = 1% of the height a 16:9 picture of this width would have, but never more than the real
  // height allows: the same picture on a TV, a portrait monitor or a small preview.
  // A portrait screen stacks "on stage" over "up next" and sizes from its width instead.
  const portrait = box.h > box.w * 1.05;
  const u = Math.max(1, (portrait ? Math.min(box.w * 0.85, box.h * 0.5) : Math.min(box.h, (box.w * 9) / 16)) / 100);
  const chars = new Map(view.characters.map((c) => [c.id, c]));
  // Full screen fills the screen itself, so it is always dark; the chosen (key) colour is for the layouts that
  // leave part of the screen to it.
  const bg = !g || g.layout === "full" ? PANEL : g.background;
  let body: ReactNode = null;
  if (g && box.w) {
    const showNext = g.showNext;
    if (g.layout === "lowerAll") {
      body = <AllBand g={g} chars={chars} u={u} portrait={portrait} box={box} />;
    } else if (g.layout === "full") {
      // Full screen is for backstage to see who is coming next: the next scene fills the screen and what is on
      // stage is a slim strip on top. With "show the next scene" off, the scene on stage fills it instead.
      const focus = showNext ? g.next : g.now;
      const withCast = !showNext || g.showNextCast;
      const cast = focus && withCast ? castOf(focus, chars) : [];
      const n = cast.length;
      const cols = portrait ? (n > 6 ? 2 : 1) : n <= 3 ? 1 : n <= 8 ? 2 : 3;
      body = (
        <div className="absolute inset-0 flex flex-col" style={{ padding: 3.5 * u, gap: 2.4 * u }}>
          {showNext && (
            <div className="flex min-w-0 shrink-0 items-center" style={{ background: "#12161F", border: "1px solid #2A303D", borderRadius: 3 * u, padding: `${1.1 * u}px ${2 * u}px`, gap: 2 * u }}>
              <Label u={u} strong={false} />
              {g.now ? <Title sc={g.now} u={u} size={3.6} oneLine /> : <Empty u={u} text="Between scenes" />}
            </div>
          )}
          <section className="flex min-h-0 min-w-0 flex-1 flex-col" style={{ gap: 2 * u }}>
            <Label next={showNext} u={u * 1.5} strong />
            {focus ? <Title sc={focus} u={u} size={8.5} /> : <Empty u={u} text={showNext ? "End of the show" : "Between scenes"} />}
            {focus && withCast && (n ? (
              <FitList u={u} max={3} min={0.4} count={n} cols={cols} stretch>
                {(k) => cast.map(({ c, mic }) => <Card key={c.id} c={c} mic={mic} g={g} u={u} scale={k} />)}
              </FitList>
            ) : <Empty u={u} text="No cast in this scene" />)}
          </section>
        </div>
      );
    } else {
      const half = g.layout === "half";
      // Half: a panel down the right side, full height (on stage above, next below), the rest left to the
      // background. On a portrait screen it takes the bottom part instead. Lower third: a band along the bottom.
      const side = half && !portrait;
      const stack = side || portrait;
      const rule = `${Math.max(2, 0.45 * u)}px solid ${ACCENT}`;
      // The side panel is narrow: everything in it a bit smaller so names fit without scrolling.
      const su = side ? u * 0.74 : u;
      body = (
        <div
          className={cx("absolute flex", side ? "inset-y-0 right-0" : "inset-x-0 bottom-0", stack && "flex-col")}
          style={{
            ...(side ? { width: "38%" } : { height: half ? "60%" : `${Math.min(box.h * 0.4, (portrait && showNext ? 44 : 25) * u)}px` }),
            padding: side ? `${3 * u}px ${2.8 * u}px` : `${(half ? 2.6 : 1.8) * u}px ${3.2 * u}px`,
            gap: (side ? 2.6 : 3.2) * u,
            background: PANEL,
            ...(side ? { borderLeft: rule } : { borderTop: rule }),
          }}
        >
          {/* Half: only the name of what is on stage; the room goes to who is in the next scene. */}
          <Side sc={g.now} g={g} chars={chars} u={su} half={half} noCast={half} />
          {showNext && (
            <>
              <span className={cx("shrink-0 self-stretch", stack ? "h-px" : "w-px")} style={{ background: "#2A303D" }} />
              <Side sc={g.next} next g={g} chars={chars} u={side ? u * 0.95 : su} half={half} grow={1} />
            </>
          )}
        </div>
      );
    }
  }
  return (
    <div ref={ref} className={cx("relative overflow-hidden font-sans", className)} style={{ background: bg }}>
      {body}
      {!g && box.w > 0 && <div className="absolute inset-0 flex items-center justify-center font-extrabold" style={{ fontSize: 3 * u, color: "#7C8597" }}>Waiting for StageMics…</div>}
    </div>
  );
}

/** Keeps a big screen awake and out of the way: no cursor after a few seconds still. */
export function useHideCursor(ms = 3000) {
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const show = () => {
      document.body.style.cursor = "";
      clearTimeout(t);
      t = setTimeout(() => (document.body.style.cursor = "none"), ms);
    };
    show();
    window.addEventListener("pointermove", show);
    return () => {
      clearTimeout(t);
      window.removeEventListener("pointermove", show);
      document.body.style.cursor = "";
    };
  }, [ms]);
}
