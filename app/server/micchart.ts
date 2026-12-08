// The mic chart: which radio-mic body pack each speaking character wears in each scene, planned on a hosted
// web page (app/ui/src/micchart.tsx) and pushed / pulled by the desktop app (micchartSync.ts).
// Pure: no Node or DOM APIs, erasable TypeScript only. The web page imports it too.
//
// Database layout (Firebase Realtime Database, rules in firebase/database.rules.json):
//   /micchart/access/people/<emailKey>     {admin?: true, by, at}   approved Google accounts (emailKey: see emailKey())
//   /micchart/access/computers/<uid>       {name, by, at}           StageMics computers an admin approved
//   /micchart/access/requests/<uid>        {name, at}               StageMics computers asking to be approved
//   /micchart/shows/<showId>/show          what StageMics pushed: name, mic count, scenes in running order, characters
//   /micchart/shows/<showId>/assign/<sceneId>/<charId> = pack (1…micCount); no entry = no pack in that scene
//   /micchart/shows/<showId>/actors/<charId> = "Sister Miata"      who plays the part (pulled into the character)
//   /micchart/shows/<showId>/notes/<sceneId>/<charId> = "Collect and change batteries"   the operator's note (chart only)
//   /micchart/shows/<showId>/acts/<sceneId> = "Act II: Son of David"   a heading before that scene (chart only)
//   /micchart/shows/<showId>/pushed|pulled|edited   {at: server time, by}; `edited` = a pack or actor changed
//
// A "pack" is a StageMics mic number: on this show mic N is the desk's Drama N body pack for 1–12 (Settings →
// Desk & mics says which desk input each mic is); higher numbers are other mics (handhelds), labelled by push.
// Push replaces show / assign (and adds StageMics' actor names); notes and acts are never overwritten by it.

import type { Gender, SoundShow } from "./model.ts";

export interface ChartScene {
  id: string;
  code: string;
  name: string;
  /** Character ids, in the show's cast order. */
  cast: string[];
  /** Cast members some cue makes live (they speak, so they need a pack). Only when `cued`. */
  live?: string[];
  /** The scene has cues in StageMics; without them, everyone in the cast counts as speaking. */
  cued?: boolean;
}
export interface ChartChar {
  name: string;
  gender: Gender;
  palette: number;
  /** 64 px photo (data URL) or "". */
  thumb: string;
  /** Who plays the part, as StageMics has it ("" = not set there). The chart's own `actors` wins. */
  actor?: string;
}
export interface ChartShow {
  name: string;
  micCount: number;
  /** What each mic is ("Drama 5", "RP MIC handheld"), index = mic number − 1. */
  micLabels?: string[];
  scenes: ChartScene[];
  characters: Record<string, ChartChar>;
}
export type ChartAssign = Record<string, Record<string, number>>;
export interface ChartStamp {
  at: number;
  by: string;
}
export interface ChartData {
  show: ChartShow;
  assign: ChartAssign;
  actors?: Record<string, string>;
  notes?: Record<string, Record<string, string>>;
  acts?: Record<string, string>;
  pushed?: ChartStamp | null;
  pulled?: ChartStamp | null;
  edited?: ChartStamp | null;
}

/** Firebase keys cannot hold "." (and a few others): the e-mail address, lower case, with "." as ",". */
export const emailKey = (email: string) => email.trim().toLowerCase().replace(/\./g, ",");
export const keyEmail = (key: string) => key.replace(/,/g, ".");

/** The chart as StageMics would push it: scenes in running order (removed ones left out), everyone's pack now. */
export function chartFromShow(show: SoundShow, micLabel: (n: number) => string = (n) => (n <= 12 ? `Drama ${n}` : `Mic ${n}`)): { show: ChartShow; assign: ChartAssign } {
  const scenes = show.scenes.filter((s) => !s.removed).sort((a, b) => a.order - b.order);
  const inCast = new Set(scenes.flatMap((s) => s.cast));
  const characters: Record<string, ChartChar> = {};
  for (const c of show.characters) if (inCast.has(c.id)) characters[c.id] = { name: c.name, gender: c.gender, palette: c.palette, thumb: c.thumb ?? "", actor: c.actor ?? "" };
  const assign: ChartAssign = {};
  for (const sc of scenes) {
    const row: Record<string, number> = {};
    for (const id of sc.cast) {
      const m = sceneMic(show, sc, id);
      if (m != null) row[id] = m;
    }
    if (Object.keys(row).length) assign[sc.id] = row;
  }
  return {
    show: {
      name: show.name,
      micCount: show.mics.length,
      micLabels: show.mics.map((m) => micLabel(m.n)),
      scenes: scenes.map((s) => {
        const cast = s.cast.filter((id) => characters[id]);
        const live = new Set(s.cues.flatMap((q) => q.live));
        return { id: s.id, code: s.code, name: s.name, cast, ...(s.cues.length ? { cued: true, live: cast.filter((id) => live.has(id)) } : {}) };
      }),
      characters,
    },
    assign,
  };
}

/** A character's pack in a scene, the same way logic.ts effectiveMic reads it (0 in scene.mics = none here). */
function sceneMic(show: SoundShow, sc: { mics: Record<string, number> }, charId: string): number | null {
  const m = sc.mics[charId];
  if (typeof m === "number") return m > 0 ? m : null;
  return show.characters.find((c) => c.id === charId)?.defaultMic ?? null;
}

/** Who needs a pack in a scene: those a cue makes live (or the whole cast when StageMics has no cues for it). */
export const speaking = (sc: ChartScene) => (sc.cued ? (sc.live ?? []) : sc.cast);

/** Who plays the part: the chart's own entry, else StageMics'. */
export const actorOf = (d: { show: ChartShow; actors?: Record<string, string> }, charId: string) => d.actors?.[charId] ?? d.show.characters[charId]?.actor ?? "";

export function packOf(assign: ChartAssign, sceneId: string, charId: string): number | null {
  const m = assign[sceneId]?.[charId];
  return typeof m === "number" && m > 0 ? m : null;
}

/** Who wears each pack in a scene (pack → character ids, cast order). */
export function wearers(chart: { assign: ChartAssign }, scene: ChartScene): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (const id of scene.cast) {
    const p = packOf(chart.assign, scene.id, id);
    if (p == null) continue;
    const list = out.get(p) ?? [];
    list.push(id);
    out.set(p, list);
  }
  return out;
}

export type ChartIssue =
  /** Two or more characters on one pack in the same scene. */
  | { kind: "same"; pack: number; sceneId: string; chars: string[] }
  /** A pack worn by someone in a scene and by someone else in the very next scene: no time to hand it over. */
  | { kind: "next"; pack: number; fromScene: string; toScene: string; from: string[]; to: string[] }
  /** A cast member a cue makes live (they speak) with no pack in that scene. V.O. and crowds without a cue are fine. */
  | { kind: "nopack"; sceneId: string; char: string };

/**
 * Everything worth flagging, in running order. "next" compares each scene with the one straight after it in
 * the chart's running order (a scene with no cast in between counts as time to swap).
 */
export function chartIssues(chart: { show: ChartShow; assign: ChartAssign }): ChartIssue[] {
  const out: ChartIssue[] = [];
  const scenes = chart.show.scenes;
  let prev: { id: string; w: Map<number, string[]> } | null = null;
  for (const sc of scenes) {
    const w = wearers(chart, sc);
    for (const [pack, chars] of [...w].sort((a, b) => a[0] - b[0])) if (chars.length > 1) out.push({ kind: "same", pack, sceneId: sc.id, chars });
    if (prev) {
      for (const [pack, to] of [...w].sort((a, b) => a[0] - b[0])) {
        const from = prev.w.get(pack);
        if (!from?.length) continue;
        const incoming = to.filter((id) => !from.includes(id));
        // Who has to take it off: those not wearing it any more (or, if all still are, everyone who had it).
        const leaving = from.filter((id) => !to.includes(id));
        if (incoming.length) out.push({ kind: "next", pack, fromScene: prev.id, toScene: sc.id, from: leaving.length ? leaving : from, to: incoming });
      }
    }
    for (const id of speaking(sc)) if (packOf(chart.assign, sc.id, id) == null) out.push({ kind: "nopack", sceneId: sc.id, char: id });
    prev = { id: sc.id, w };
  }
  return out;
}

/** One pack's story through the show: runs of scenes with the same wearer(s), gaps left out. */
export interface PackRun {
  chars: string[];
  /** Scene ids, consecutive in running order. */
  scenes: string[];
}
export function packTimeline(chart: { show: ChartShow; assign: ChartAssign }, pack: number): PackRun[] {
  const runs: PackRun[] = [];
  let last: PackRun | null = null;
  let lastIndex = -2;
  chart.show.scenes.forEach((sc, i) => {
    const chars = wearers(chart, sc).get(pack);
    if (!chars?.length) return;
    const same = last && lastIndex === i - 1 && last.chars.length === chars.length && last.chars.every((c) => chars.includes(c));
    if (same) last!.scenes.push(sc.id);
    else {
      last = { chars: [...chars], scenes: [sc.id] };
      runs.push(last);
    }
    lastIndex = i;
  });
  return runs;
}

// ---------------------------------------------------------------- pull

export interface PullChange {
  sceneId: string;
  code: string;
  charId: string;
  name: string;
  from: number | null;
  to: number | null;
}
export interface PullPlan {
  /** Per-scene pack changes a performer will notice (effective pack before → after). */
  changes: PullChange[];
  /** Who plays whom, where the chart says something else than StageMics. */
  actors: { charId: string; name: string; from: string; to: string }[];
  /** Chart scenes / cast members StageMics no longer has: left alone. */
  skipped: string[];
  /** Packs above this show's mic count: left alone. */
  invalid: string[];
  /** New `mics` per scene, to apply as is. */
  apply: { sceneMics: Record<string, Record<string, number>> };
}

/**
 * What pulling the chart would do to the show: each scene's packs (`SoundScene.mics`, overriding the character's
 * usual pack where they differ, 0 = none), and actor names. Usual packs are left alone. Scenes and cast members
 * the chart does not know keep the pack they have now.
 */
export function planPull(show: SoundShow, chart: { show: ChartShow; assign: ChartAssign; actors?: Record<string, string> }): PullPlan {
  const chartScenes = new Map(chart.show.scenes.map((s) => [s.id, s]));
  const local = show.scenes.filter((s) => !s.removed).sort((a, b) => a.order - b.order);
  const localIds = new Set(local.map((s) => s.id));
  const skipped: string[] = [];
  const invalid: string[] = [];
  for (const cs of chart.show.scenes) if (!localIds.has(cs.id)) skipped.push(`Scene ${cs.code} ${cs.name} is no longer in StageMics`);

  // The pack each cast member should wear in each local scene.
  const want = new Map<string, Map<string, number | null>>();
  for (const sc of local) {
    const cs = chartScenes.get(sc.id);
    const row = new Map<string, number | null>();
    for (const id of sc.cast) {
      let p = sceneMic(show, sc, id);
      if (cs && cs.cast.includes(id)) {
        const c = packOf(chart.assign, sc.id, id);
        if (c != null && (c > show.mics.length || !Number.isInteger(c))) invalid.push(`${show.characters.find((x) => x.id === id)?.name ?? id} in scene ${sc.code}: pack ${c} (this show has ${show.mics.length})`);
        else p = c;
      } else if (cs) skipped.push(`${show.characters.find((x) => x.id === id)?.name ?? id} is in scene ${sc.code} now but was not when the chart was pushed`);
      row.set(id, p);
    }
    want.set(sc.id, row);
  }

  // Usual packs (defaultMic) stay as they are: a scene that differs gets its own pack (or 0 = none).
  const dflt = (id: string) => show.characters.find((c) => c.id === id)?.defaultMic ?? null;

  const sceneMics: Record<string, Record<string, number>> = {};
  const changes: PullChange[] = [];
  for (const sc of local) {
    const row = want.get(sc.id)!;
    const mics: Record<string, number> = {};
    for (const [id, p] of row) {
      const d = dflt(id);
      if (p !== d) mics[id] = p ?? 0;
      const before = sceneMic(show, sc, id);
      if (before !== p) changes.push({ sceneId: sc.id, code: sc.code, charId: id, name: show.characters.find((c) => c.id === id)?.name ?? id, from: before, to: p });
    }
    sceneMics[sc.id] = mics;
  }
  const actors = show.characters
    .filter((c) => typeof chart.actors?.[c.id] === "string" && chart.actors[c.id].trim() !== (c.actor ?? ""))
    .map((c) => ({ charId: c.id, name: c.name, from: c.actor ?? "", to: chart.actors![c.id].trim().slice(0, 80) }));
  return { changes, actors, skipped, invalid, apply: { sceneMics } };
}

/** Short text for one pull change, e.g. "Scene 4 · Eliab: pack 3 → 5". */
export const describeChange = (c: PullChange) => `Scene ${c.code} · ${c.name}: ${c.from == null ? "no pack" : `pack ${c.from}`} → ${c.to == null ? "no pack" : `pack ${c.to}`}`;

// ---------------------------------------------------------------- the page and its config

/** What the chart page needs to reach the database (public values; in the link's #hash, never sent to a server). */
export interface ChartPageConfig {
  apiKey: string;
  projectId: string;
  databaseURL: string;
  authDomain: string;
  /** "host:dbPort:authPort" of the Firebase emulators, development only. */
  emu?: string;
}

/**
 * The chart page's address (`url`, to show and keep) and the link that opens it with this computer's Firebase
 * config and show (`open`). With the emulators the page is this app's own copy (`localOrigin`/micchart.html).
 */
export function micChartLinks(c: { apiKey: string; projectId: string; databaseURL: string; emulatorHost: string }, hostedUrl: string, showId: string, localOrigin: string) {
  if (!c.apiKey || !c.projectId) return null;
  const cfg: ChartPageConfig = { apiKey: c.apiKey, projectId: c.projectId, databaseURL: c.databaseURL || `https://${c.projectId}-default-rtdb.firebaseio.com`, authDomain: `${c.projectId}.firebaseapp.com`, ...(c.emulatorHost ? { emu: c.emulatorHost } : {}) };
  const url = c.emulatorHost ? `${localOrigin.replace(/\/$/, "")}/micchart.html` : hostedUrl || `https://${c.projectId}.web.app/micchart.html`;
  const b64 = btoa(JSON.stringify(cfg)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { url, open: `${url}#show=${encodeURIComponent(showId)}&c=${b64}`, config: cfg };
}

/** Reads the `c=` part of a chart link back (see micChartLinks). */
export function readChartConfig(b64: string): ChartPageConfig | null {
  try {
    const j = JSON.parse(atob(b64.replace(/-/g, "+").replace(/_/g, "/"))) as Partial<ChartPageConfig>;
    return j.apiKey && j.projectId && j.databaseURL ? { apiKey: j.apiKey, projectId: j.projectId, databaseURL: j.databaseURL, authDomain: j.authDomain || `${j.projectId}.firebaseapp.com`, ...(j.emu ? { emu: j.emu } : {}) } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- where a pack comes from and goes to

export interface PackMove {
  sceneId: string;
  chars: string[];
  /** The scene right before / after: no time to swap ("***" on the operator's sheet). */
  tight: boolean;
}
/**
 * For one cast member's pack in a scene: who had it in the last earlier scene that used it (`collect`, unless it
 * was this same character: `keptFrom`), and who wears it next (`give`, or `keepsTo` when it is this character again).
 */
export function packMoves(d: { show: ChartShow; assign: ChartAssign }, sceneId: string, charId: string) {
  const pack = packOf(d.assign, sceneId, charId);
  const scenes = d.show.scenes;
  const i = scenes.findIndex((s) => s.id === sceneId);
  if (pack == null || i < 0) return null;
  const find = (from: number, step: number): PackMove | null => {
    for (let j = from; j >= 0 && j < scenes.length; j += step) {
      const w = wearers(d, scenes[j]).get(pack);
      if (w?.length) return { sceneId: scenes[j].id, chars: w, tight: Math.abs(j - i) === 1 };
    }
    return null;
  };
  const before = find(i - 1, -1);
  const after = find(i + 1, 1);
  const mine = (m: PackMove | null) => !!m && m.chars.includes(charId);
  return {
    pack,
    collect: before && !mine(before) ? before : null,
    keptFrom: mine(before) ? before : null,
    give: after && !mine(after) ? after : null,
    keepsTo: mine(after) ? after : null,
  };
}

// ---------------------------------------------------------------- import from the producer's spreadsheet

/** One row of the sheet's "Mic Chart" tab: Scene | Actor | Character | Pack | Note, or an act heading. */
export interface SheetRow {
  act?: string;
  scene: string;
  actor: string;
  character: string;
  pack: number | null;
  note: string;
}

/**
 * Rows from the sheet (an .xlsx tab or text pasted from it, columns A–E). The scene is written once per group:
 * carried down. A row with only column A that says "Act …" or "Intermission" is a heading.
 */
export function sheetRows(cells: string[][]): SheetRow[] {
  const out: SheetRow[] = [];
  let scene = "";
  let act: string | undefined;
  for (const r of cells) {
    const [a = "", b = "", c = "", d = "", e = ""] = r.map((x) => (x ?? "").replace(/\s+/g, " ").trim());
    if (!a && !b && !c && !d && !e) continue;
    if (/^scenes?$/i.test(a) && /character/i.test(c)) continue;
    if (a && !b && !c && !d && /^(act\b|intermission)/i.test(a)) {
      // "Act II: Son of David" then "Act II Opening: Rewind": the first act line before a scene names it.
      if (/^act\b/i.test(a) && !act) act = a;
      continue;
    }
    if (a) scene = a;
    if (!c) continue;
    const n = Number(d);
    out.push({ ...(act && a ? { act } : {}), scene, actor: b, character: c, pack: d && Number.isFinite(n) && n > 0 ? Math.round(n) : null, note: e });
    if (a) act = undefined;
  }
  return out;
}

const norm = (t: string) =>
  t
    .toLowerCase()
    .replace(/\(now ([^)]+)\)/g, " $1 ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[.’'"“”]/g, (m) => (m === "’" || m === "'" ? "'" : ""))
    .replace(/^\s*the\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
/** "Deborah (Now Danny)" → "danny"; otherwise the name without brackets, trailing dots or a leading "The". */
const sheetName = (t: string) => {
  const now = /\(now ([^)]+)\)/i.exec(t);
  return norm(now ? now[1] : t);
};
/** "Scene 12: Stop!" ↔ "Scene 12 · The Truth Revealed", "Prologue" ↔ "Prologue · The Promise". */
const sceneKey = (t: string) => {
  const m = /^\s*scene\s*(\d+)/i.exec(t);
  if (m) return `scene ${Number(m[1])}`;
  return norm(t.split(/[:·]/)[0]);
};

export interface ImportMatch {
  row: SheetRow;
  index: number;
  sceneId: string | null;
  /** The cast member it matched in that scene, or null. */
  charId: string | null;
  /** Why it did not match, when it did not. */
  why?: string;
  /** Unmatched, but a cast member of that name is in other scenes (the sheet may group scenes differently). */
  elsewhere?: { sceneId: string; charId: string }[];
}
export interface ImportPlan {
  matches: ImportMatch[];
  /** Matched rows whose pack differs from the chart (shown, never applied: StageMics has the packs). */
  packDiffs: { index: number; sceneId: string; charId: string; sheet: number | null; chart: number | null }[];
  /** Act headings: scene id → heading. */
  acts: Record<string, string>;
}

/**
 * Matches sheet rows to the chart's scenes and casts by name, tolerating "Rabbi" for "Rabbi Ezra", "Herald" for
 * "The Herald", "Martha." and "Caleb (Shepherds)". Anything else is left unmatched for a person to pick.
 */
export function planImport(d: { show: ChartShow; assign: ChartAssign }, rows: SheetRow[]): ImportPlan {
  const byKey = new Map<string, ChartScene>();
  for (const sc of d.show.scenes) {
    const k = sceneKey(sc.name);
    if (!byKey.has(k)) byKey.set(k, sc);
  }
  const name = (id: string) => norm(d.show.characters[id]?.name ?? "");
  const matches: ImportMatch[] = [];
  const packDiffs: ImportPlan["packDiffs"] = [];
  const acts: Record<string, string> = {};
  rows.forEach((row, index) => {
    const sc = byKey.get(sceneKey(row.scene)) ?? null;
    if (sc && row.act && !acts[sc.id]) acts[sc.id] = row.act;
    if (!sc) return matches.push({ row, index, sceneId: null, charId: null, why: `no scene “${row.scene}” in StageMics` });
    const want = sheetName(row.character);
    let hit = sc.cast.filter((id) => name(id) === want);
    // "Rabbi" for "Rabbi Ezra" (not the other way: "Martha Friend" is not Martha).
    if (!hit.length) hit = sc.cast.filter((id) => want.length >= 3 && name(id).startsWith(want + " "));
    if (hit.length !== 1) {
      const elsewhere = d.show.scenes.flatMap((o) => o.cast.filter((id) => o.id !== sc.id && name(id) === want).map((charId) => ({ sceneId: o.id, charId })));
      return matches.push({ row, index, sceneId: sc.id, charId: null, why: hit.length ? "more than one cast member fits" : `not in ${sc.name.split(" · ")[0]}'s cast`, ...(elsewhere.length ? { elsewhere } : {}) });
    }
    matches.push({ row, index, sceneId: sc.id, charId: hit[0] });
    const chart = packOf(d.assign, sc.id, hit[0]);
    if (row.pack !== chart) packDiffs.push({ index, sceneId: sc.id, charId: hit[0], sheet: row.pack, chart });
  });
  return { matches, packDiffs, acts };
}
