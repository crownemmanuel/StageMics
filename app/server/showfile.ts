// Show files: the whole show in one file, to move it to another computer or keep a copy. Characters (with their
// photos), scenes with cast, mic changes and cues, effect presets, the mic → desk input and Dante table, the
// music-panel channels, the recorder's always-on tracks, and the desk's address for reference.
//
// Import replaces the show after keeping a copy of the old one in backups/. It never touches the desk and
// never takes the app out of dry run.

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { UserError } from "./errors.ts";
import { migrateShow, type Settings, type SoundShow } from "./model.ts";
import { DATA_DIR, PHOTO_DIR, writeAtomic } from "./store.ts";

export const SHOW_FILE_FORMAT = "stagemics.show";
export const SHOW_FILE_VERSION = 1;
export const SHOW_FILE_EXT = ".stagemics.json";
export const DEFAULT_SHOWS_FOLDER = join(homedir(), "Documents", "StageMics Shows");
const BACKUP_DIR = join(DATA_DIR, "backups");
const PHOTO_MAX = 8_000_000;

export interface ShowFile {
  format: typeof SHOW_FILE_FORMAT;
  version: number;
  app: string;
  appVersion: string;
  exportedAt: string;
  show: SoundShow;
  /** Character photos: file name in photos/ → base64. */
  photos: Record<string, string>;
  /** The desk this show ran on (for reference; applied on import only when asked, and always in dry run). */
  desk: { host: string; port: number; baseChannel: number };
}

const safeName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "Show";
const stamp = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}.${String(d.getMinutes()).padStart(2, "0")}`;

export function buildShowFile(show: SoundShow, settings: Settings, appVersion: string): ShowFile {
  const photos: Record<string, string> = {};
  for (const c of show.characters) {
    if (!c.photo || photos[c.photo]) continue;
    try {
      photos[c.photo] = readFileSync(join(PHOTO_DIR, c.photo)).toString("base64");
    } catch {
      /* photo file gone: the character keeps its placeholder face */
    }
  }
  const { host, port, baseChannel } = settings.desk;
  return { format: SHOW_FILE_FORMAT, version: SHOW_FILE_VERSION, app: "StageMics", appVersion, exportedAt: new Date().toISOString(), show, photos, desk: { host, port, baseChannel } };
}

/** Write the show file into `folder` (default Documents/StageMics Shows). Returns where. */
export function writeShowFile(file: ShowFile, folder?: string) {
  const dir = resolve(folder || DEFAULT_SHOWS_FOLDER);
  mkdirSync(dir, { recursive: true });
  let path = join(dir, `${safeName(file.show.name)} ${stamp()}${SHOW_FILE_EXT}`);
  for (let i = 2; existsSync(path); i++) path = join(dir, `${safeName(file.show.name)} ${stamp()} (${i})${SHOW_FILE_EXT}`);
  writeAtomic(path, JSON.stringify(file, null, 1));
  return { path, folder: dir };
}

export interface ParsedShow {
  show: SoundShow;
  photos: Record<string, Buffer>;
  desk: ShowFile["desk"] | null;
  from: string;
}

/** A StageMics show file, or a plain show.json from a StageMics data folder. Throws UserError for anything else. */
export function parseShowFile(text: string): ParsedShow {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new UserError("That file is not a StageMics show file (not JSON)");
  }
  if (!raw || typeof raw !== "object") throw new UserError("That file is not a StageMics show file");
  const r = raw as Partial<ShowFile> & Record<string, unknown>;
  let showRaw: unknown;
  let photosRaw: Record<string, unknown> = {};
  let desk: ShowFile["desk"] | null = null;
  let from = "show file";
  if (r.format === SHOW_FILE_FORMAT) {
    if (typeof r.version === "number" && r.version > SHOW_FILE_VERSION) throw new UserError(`That show file is from a newer StageMics (format ${r.version}); update this app first`);
    showRaw = r.show;
    photosRaw = r.photos && typeof r.photos === "object" ? (r.photos as Record<string, unknown>) : {};
    const d = r.desk as Record<string, unknown> | undefined;
    if (d && typeof d.host === "string" && typeof d.port === "number" && typeof d.baseChannel === "number") desk = { host: d.host, port: d.port, baseChannel: d.baseChannel };
    from = `${r.app ?? "StageMics"} ${r.appVersion ?? ""} show file`.replace(/\s+/g, " ").trim();
  } else if (Array.isArray(r.scenes) && Array.isArray(r.characters) && Array.isArray(r.mics)) {
    showRaw = r;
    from = "show.json";
  } else if (Array.isArray(r.scenes) && !Array.isArray(r.mics)) {
    throw new UserError("That looks like a LiveStage show: use Import scenes from LiveStage instead");
  } else throw new UserError("That file is not a StageMics show file");
  let show: SoundShow;
  try {
    show = migrateShow(showRaw);
  } catch (e) {
    throw new UserError(`That show file could not be read: ${e instanceof Error ? e.message : e}`);
  }
  const photos: Record<string, Buffer> = {};
  for (const [name, b64] of Object.entries(photosRaw)) {
    if (!/^[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(name) || typeof b64 !== "string") continue;
    const buf = Buffer.from(b64, "base64");
    if (buf.length && buf.length <= PHOTO_MAX) photos[name] = buf;
  }
  return { show, photos, desk, from };
}

export function summarize(p: ParsedShow) {
  const s = p.show;
  return {
    name: s.name,
    from: p.from,
    scenes: s.scenes.filter((x) => !x.removed).length,
    cues: s.scenes.reduce((t, x) => t + x.cues.length, 0),
    characters: s.characters.length,
    presets: s.presets.length,
    mics: s.mics.length,
    photos: s.characters.filter((c) => c.photo && p.photos[c.photo]).length,
    desk: p.desk,
  };
}

/** Keep a copy of the show that is about to be replaced. Returns the copy's path. */
export function backupShow(show: SoundShow) {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const path = join(BACKUP_DIR, `show ${stamp()} ${Date.now().toString(36)}.json`);
  writeAtomic(path, JSON.stringify(show, null, 1));
  // Keep the newest 30.
  try {
    const old = readdirSync(BACKUP_DIR).filter((f) => f.startsWith("show ")).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 30))) unlinkSync(join(BACKUP_DIR, f));
  } catch {
    /* best effort */
  }
  return path;
}

/** Put the file's photos in photos/ (never over another file); characters whose photo did not come lose it. */
export function placePhotos(p: ParsedShow) {
  mkdirSync(PHOTO_DIR, { recursive: true });
  const renamed: Record<string, string> = {};
  for (const [name, buf] of Object.entries(p.photos)) {
    let target = name;
    const path = () => join(PHOTO_DIR, target);
    if (existsSync(path())) {
      try {
        if (readFileSync(path()).equals(buf)) {
          renamed[name] = target;
          continue;
        }
      } catch {
        /* unreadable: write under a new name */
      }
      target = `${name.replace(/\.[^.]+$/, "")}-${Date.now().toString(36)}${name.slice(name.lastIndexOf("."))}`;
    }
    writeAtomic(path(), buf);
    renamed[name] = target;
  }
  for (const c of p.show.characters) if (c.photo) c.photo = renamed[c.photo] ?? null;
}

// ---------------------------------------------------------------- show presets (saved versions of the show)
// The whole show as it is now, kept in the data folder under a name, to recall later exactly as it was: the
// same file as an export (photos included, so a later retake does not change it). Recall is an import.

const PRESET_DIR = join(DATA_DIR, "show-presets");
const PRESET_ID = /^sp_[a-z0-9]+$/;

export interface ShowPresetInfo {
  id: string;
  name: string;
  /** When it was saved (ms). */
  at: number;
  showName: string;
  scenes: number;
  characters: number;
}
interface ShowPresetFile extends ShowFile {
  preset: { id: string; name: string; at: number };
}

const presetPath = (id: string) => {
  if (!PRESET_ID.test(id)) throw new UserError("No such show preset");
  return join(PRESET_DIR, `${id}.json`);
};

export function saveShowPreset(file: ShowFile, name: string): ShowPresetInfo {
  mkdirSync(PRESET_DIR, { recursive: true });
  const at = Date.now();
  let id = `sp_${at.toString(36)}`;
  for (let i = 2; existsSync(join(PRESET_DIR, `${id}.json`)); i++) id = `sp_${at.toString(36)}${i}`;
  const clean = name.replace(/[\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || `${file.show.name} ${stamp()}`;
  const out: ShowPresetFile = { ...file, preset: { id, name: clean, at } };
  writeAtomic(join(PRESET_DIR, `${id}.json`), JSON.stringify(out));
  return infoOf(out);
}

function infoOf(f: ShowPresetFile): ShowPresetInfo {
  return { id: f.preset.id, name: f.preset.name, at: f.preset.at, showName: f.show.name, scenes: f.show.scenes.filter((x) => !x.removed).length, characters: f.show.characters.length };
}

/** Saved show presets, newest first. Unreadable files are skipped. */
export function listShowPresets(): ShowPresetInfo[] {
  if (!existsSync(PRESET_DIR)) return [];
  const out: ShowPresetInfo[] = [];
  for (const f of readdirSync(PRESET_DIR)) {
    if (!f.endsWith(".json") || !PRESET_ID.test(f.slice(0, -5))) continue;
    try {
      const j = JSON.parse(readFileSync(join(PRESET_DIR, f), "utf8")) as ShowPresetFile;
      if (j?.preset?.id && j.show) out.push(infoOf(j));
    } catch {
      /* half-written or damaged: not offered */
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

/** The preset's file text (a show file), for parseShowFile. */
export function readShowPreset(id: string): string {
  const p = presetPath(id);
  if (!existsSync(p)) throw new UserError("No such show preset");
  return readFileSync(p, "utf8");
}

export function removeShowPreset(id: string) {
  const p = presetPath(id);
  if (!existsSync(p)) throw new UserError("No such show preset");
  unlinkSync(p);
}
