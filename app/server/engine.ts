// The one command handler. Every input (operator screen, backstage phones, OSC from LiveStage, JSON API,
// MCP, the cloud) calls Engine.run(); it validates, changes state, sends the desk its bytes and tells
// everyone. The desk's own reports (DliveParser events) are the truth for what is live.
//
// Mute safety: mutes are written synchronously before anything that can wait (fades, network). Applying a
// cue mutes first, then sets saved levels (only when a scene goes live), then effects, then opens mics.
// Panic and End scene never wait on anything.
//
// The Dante audio input (audio.ts) and the recorder (recorder.ts) hang off the engine: they read what it
// says is live and never write to the desk. The recorder follows every change after it is applied (flush).
// So does the Shader link (shader.ts), which sends scene starts and ends to Shader's video recorder.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { dliveFader, dliveGetFader, dliveGetMute, dliveGetName, dliveGetSendLevel, dliveMute, dliveSendLevel, dliveSetName, dbToLevel, levelToDb, type DliveChannel, type DliveEvent } from "../../shared/dlive.ts";
import { AudioInput, listDevices } from "./audio.ts";
import { DeskLink } from "./desk.ts";
import { testDesk } from "./deskTest.ts";
import { UserError } from "./errors.ts";
import type { MicTarget } from "./logic.ts";
import {
  assignMic, backstageView, castWithMics, charById, charFader, cueTargets, deskLabel, fmtDb, holderOf, trimFrom, detectMicsFromNames, effectiveMic, effectiveMics, micLive, micSig, nextSceneFor, sceneCheckState, presetById, presetChannels, resolvePreset, resolveScene, resolveWho, sceneById, sendDb, visibleScenes,
} from "./logic.ts";
import {
  AVATAR_PALETTE, FX_AMOUNTS, NOTE_MAX, chKey, clampLevelDb, micInput, migrateShow, readGreenroom, sendKey, uid,
  type Cue, type CueTrigger, type DeskStatus, type EffectPreset, type FxAmount, type FxChoice, type MeterFrame, type Runtime, type Settings, type SoundScene, type SoundShow,
} from "./model.ts";
import { describeChange, micChartLinks, planPull } from "./micchart.ts";
import { MicChartLink } from "./micchartSync.ts";
import { Recorder } from "./recorder.ts";
import { ShaderLink } from "./shader.ts";
import { DEFAULT_SHOWS_FOLDER, backupShow, buildShowFile, listShowPresets, parseShowFile, placePhotos, readShowPreset, removeShowPreset, saveShowPreset, summarize, writeShowFile } from "./showfile.ts";
import { SOUND_COMMANDS, type SoundCommand } from "./spec.ts";
import { loadDeskNames, loadLive, saveDeskNames, saveLive, saveSettings, saveShow, type DeskNameStash, type LiveFile } from "./store.ts";

/** "photos": the cast photos phone page (/photos), which may only set a character's photo. */
export type Source = "ui" | "backstage" | "photos" | "osc" | "api" | "mcp" | "cloud" | "internal";

export { UserError };

type Args = Record<string, unknown>;

export interface EngineEvents {
  /** Something changed; `show` / `settings` say which files changed too. */
  change(what: { show: boolean; settings: boolean; runtime: boolean }): void;
  /** A mic's live state changed, from any source (cue, operator, the desk itself). */
  mic(n: number, name: string, live: boolean): void;
  cue(sceneId: string, cue: number): void;
  log(msg: string): void;
  /** Levels and the recorder's pulse, ~10 times a second while audio comes in (not part of `change`). */
  meters(frame: MeterFrame): void;
}

interface Fade {
  from: DliveChannel;
  to: DliveChannel;
  start: number;
  end: number;
  t0: number;
  dur: number;
  last: number;
  mic: number;
}

const FADE_TICK_MS = 50;

/** Who counts as "remote" for Manual takeover: everything but the operator screen and the backstage page. */
const REMOTE = new Set<Source>(["osc", "api", "mcp"]);
/** Show control that is not marked live (it changes no mic) but still moves the show along. */
const SHOW_CONTROL = new Set(["scene.select", "scene.next", "rec.start", "rec.stop", "rec.mark", "shader.mark"]);
/** While a fade runs the screens hear about it this often, not on every 50 ms step. */
const FADE_PUBLISH_MS = 200;
/** Mutes written this long before the desk link was found dead are sent again (silence 13 s + a heartbeat). */
const RESEND_WINDOW_MS = 20_000;

// ---------------------------------------------------------------- argument checks

const s = (a: Args, k: string, required = true): string => {
  const v = a[k];
  if (v === undefined || v === null || v === "") {
    if (required) throw new UserError(`${k} is required`);
    return "";
  }
  if (typeof v !== "string" && typeof v !== "number") throw new UserError(`${k} must be text`);
  return String(v);
};
const n = (a: Args, k: string, lo: number, hi: number): number => {
  const v = typeof a[k] === "string" ? Number(a[k]) : a[k];
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) throw new UserError(`${k} must be a number from ${lo} to ${hi}`);
  return v;
};
const b = (a: Args, k: string): boolean => {
  const v = a[k];
  if (v === true || v === 1 || v === "1" || v === "true" || v === "on" || v === "live") return true;
  if (v === false || v === 0 || v === "0" || v === "false" || v === "off" || v === "muted") return false;
  throw new UserError(`${k} must be true or false`);
};

export class Engine {
  show: SoundShow;
  settings: Settings;
  rt: Runtime;
  desk: DeskLink;
  audio: AudioInput;
  rec: Recorder;
  shader: ShaderLink;
  micchart: MicChartLink;
  private ev: EngineEvents;
  private fades = new Map<string, Fade>();
  private fadeTimer: ReturnType<typeof setInterval> | null = null;
  /** Send levels from before an effect took a send over: mic → send key → level. */
  private bases: Record<string, Record<string, number>> = {};
  /** Mutes asked for while the desk link was down: sent as soon as it is back. */
  private pending = new Map<number, boolean>();
  /**
   * The last mute / unmute written per mic. A link that dies is only noticed after ~13 s of silence, and
   * what was written in that time may never have reached the desk: those go out again when it is back.
   */
  private recent = new Map<number, { muted: boolean; at: number }>();
  /**
   * The same for effect send levels (send key → level): one that could not be written because the link was
   * down waits here and goes out when the desk is back, so an effect cleared while the desk was away does
   * not stay on the mic. `recentSends` are the last ones written, for the link that died unnoticed.
   */
  private pendingSends = new Map<string, { from: DliveChannel; to: DliveChannel; level: number }>();
  private recentSends = new Map<string, { from: DliveChannel; to: DliveChannel; level: number; at: number }>();
  /** The same for faders set by a saved-level recall (mic → level byte). */
  private pendingLevels = new Map<number, number>();
  private recentLevels = new Map<number, { level: number; at: number }>();
  /** Desk channels the screens and the rules use (see `watched`), for the show as it was at `watchedAt`. */
  private watchedSet: { show: SoundShow; at: number; all: Set<string>; mics: Set<string> } | null = null;
  private slowLogs = new Map<string, { at: number; msg: string | null; timer: ReturnType<typeof setTimeout> | null }>();
  private lastLiveJson = "";
  private dirty = { show: false, settings: false, runtime: false };
  private flushQueued = false;
  /** The desk's own channel names, saved before the first rename after the cast (Settings.deskNames). */
  private nameStash: DeskNameStash | null = loadDeskNames();
  /** Desk input → the name StageMics last wrote there; cleared when the desk reconnects or recalls a scene. */
  private namesWritten = new Map<number, string>();
  private lastMic = new Map<number, boolean | undefined>();
  /** What the Dante feed says per channel; rt.signal is the part that counts (see publishSignal). */
  private rawSignal: Map<number, boolean> | null = null;
  private lastCue = "";
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Extra work some commands need (import, detect), plugged in by main.ts. */
  hooks: { restartOsc?: () => Promise<void>; importLiveStage?: (a: Args) => Promise<unknown>; importSources?: () => Promise<unknown>; network?: (cmd: string, a: Args) => Promise<unknown>; lan?: () => { address: string; name: string }[] } = {};

  constructor(show: SoundShow, settings: Settings, ev: EngineEvents, appVersion: string, readOnlyDesk: boolean) {
    this.show = show;
    this.settings = settings;
    this.ev = ev;
    if (!settings.photos.key) {
      settings.photos.key = joinKey();
      saveSettings(settings);
    }
    const live: LiveFile | null = loadLive();
    const keepScene = live && sceneById(show, live.activeSceneId) ? live.activeSceneId : null;
    this.rt = {
      selectedSceneId: keepScene ?? visibleScenes(show)[0]?.id ?? null,
      activeSceneId: keepScene,
      nextSceneId: live && sceneById(show, live.nextSceneId) ? live.nextSceneId! : null,
      nextPinned: !!(live && live.nextPinned && sceneById(show, live.nextSceneId)),
      cue: keepScene ? live!.cue : -1,
      fx: keepScene ? { ...live!.fx } : {},
      desk: { status: "offline", host: settings.desk.host, port: settings.desk.port, error: null, since: Date.now(), queried: false },
      channels: {},
      sends: {},
      livestage: { lastAt: null, from: null, protocol: null, lastCommand: null },
      osc: { status: "off", port: settings.network.oscPort, error: null },
      cloud: { status: "off", error: null, at: null },
      meters: null,
      meterSource: null,
      deskNames: { saved: 0, host: null },
      lan: [],
      appVersion,
      audio: { status: "off", source: settings.audio.source, device: null, rate: null, channels: [], error: null, since: Date.now(), gaps: 0, silent: false },
      signal: null,
      rec: null!,
      shader: null!,
      trims: { ...(live?.trims ?? {}) },
      manual: { on: live?.manual === true, since: live?.manual ? Date.now() : null, ignored: 0, last: null },
    };
    this.rec = new Recorder({
      show: () => this.show,
      rt: () => this.rt,
      settings: () => this.settings,
      log: (m) => ev.log(m),
      changed: () => {
        this.dirty.runtime = true;
        this.queueFlush();
      },
    });
    this.rt.rec = this.rec.st;
    this.shader = new ShaderLink({
      show: () => this.show,
      rt: () => this.rt,
      settings: () => this.settings,
      audioAt: () => this.rec.where(),
      version: appVersion,
      log: (m) => ev.log(m),
      changed: () => {
        this.dirty.runtime = true;
        this.queueFlush();
      },
    });
    this.rt.shader = this.shader.st;
    // Its sign-in and push / pull times are settings: saved and sent to the screens with the next flush.
    this.micchart = new MicChartLink({
      settings: () => this.settings,
      show: () => this.show,
      saveSettings: () => {
        this.dirty.settings = true;
        this.queueFlush();
      },
      log: (m) => ev.log(m),
    });
    this.audio = new AudioInput(
      {
        log: (m) => ev.log(m),
        status: (st) => {
          this.rt.audio = st;
          this.rt.meterSource = st.status === "running" ? (st.source === "test" ? "Test signal" : "Dante") : null;
          if (st.status !== "running") this.rt.meters = null;
          this.dirty.runtime = true;
          this.queueFlush();
        },
        levels: (by) => this.onLevels(by),
        signal: (by) => {
          this.rawSignal = by.size ? new Map(by) : null;
          this.publishSignal();
          this.dirty.runtime = true;
          this.queueFlush();
        },
      },
      this.rec,
    );
    if (live) this.bases = live.bases;
    if (keepScene) ev.log(`restored after a restart: scene ${sceneById(show, keepScene)?.code} cue ${(live?.cue ?? -1) + 1} was active (nothing re-sent to the desk)`);
    this.desk = new DeskLink(
      {
        status: (st, err) => this.onDeskStatus(st, err),
        connected: () => this.onDeskConnected(),
        event: (e) => this.onDeskEvent(e),
        heartbeat: () => {
          const ch = micInput(this.show, this.show.mics[0]?.n ?? 1);
          return ch ? dliveGetMute(this.desk.n, ch) : null;
        },
        log: (m) => ev.log(m),
      },
      readOnlyDesk,
    );
    this.desk.configure(settings.desk);
    if (settings.desk.mode === "dry") this.seedDry();
    this.rt.deskNames = this.stashInfo();
  }

  // ---------------------------------------------------------------- the command handler

  /** Run a command. Throws UserError for bad input; returns the result (a promise for the few async ones). */
  run(cmd: string, a: Args = {}, source: Source = "api"): unknown {
    const spec = (SOUND_COMMANDS as Record<string, { backstage?: boolean; live?: boolean }>)[cmd];
    if (!spec) throw new UserError(`Unknown command "${cmd}"`);
    if (source === "backstage" && !spec.backstage) throw new UserError(`${cmd} is not allowed from the backstage page`);
    if (source === "photos" && cmd !== "character.photo") throw new UserError(`${cmd} is not allowed from the cast photos page`);
    // Manual takeover: the show is run by hand. Show commands from outside the operator screen still arrive and
    // are counted and logged, but nothing acts on them (the backstage page's mic checks are not show control).
    if (this.rt.manual.on && REMOTE.has(source) && (spec.live || SHOW_CONTROL.has(cmd))) {
      this.rt.manual.ignored++;
      this.rt.manual.last = { cmd, from: source === "osc" ? `OSC${this.rt.livestage.from ? ` from ${this.rt.livestage.from}` : ""}` : source === "mcp" ? "an agent (MCP)" : "the API", at: Date.now() };
      this.dirty.runtime = true;
      this.queueFlush();
      this.logSlow(`manual:${source}:${cmd}`, `manual takeover: ignored ${source} → ${cmd}${Object.keys(a).length ? " " + JSON.stringify(a) : ""}`);
      throw new UserError("Manual takeover is on: StageMics ignores remote show commands until the operator turns it off");
    }
    if (spec.live) {
      const line = `${source} → ${cmd}${Object.keys(a).length ? " " + JSON.stringify(a) : ""}`;
      // A fader being dragged is 15 commands a second: one line a second (and the last one) is enough.
      if (cmd === "level" || (cmd === "extra" && a.db !== undefined && a.live === undefined)) this.logSlow(`${source}:${cmd}:${String(a.who ?? a.extra)}`, line);
      else this.ev.log(line);
    }
    try {
      return this.exec(cmd as SoundCommand, a, source);
    } finally {
      this.queueFlush();
    }
  }

  /** A scene's mic'd cast and its non-speaking walk-ons; mics and cues drop anyone no longer in the cast. */
  private setSceneCast(sc: SoundScene, cast: string[], walkOns: string[]) {
    sc.cast = [...new Set(cast)];
    this.setWalkOns(sc, walkOns.filter((id) => !sc.cast.includes(id)));
    for (const id of Object.keys(sc.mics)) if (!sc.cast.includes(id)) delete sc.mics[id];
    for (const q of sc.cues) {
      q.live = q.live.filter((x) => sc.cast.includes(x));
      for (const id of Object.keys(q.fx)) if (!sc.cast.includes(id)) delete q.fx[id];
    }
  }

  private setWalkOns(sc: SoundScene, ids: string[]) {
    const w = [...new Set(ids)];
    if (w.length) sc.walkOns = w;
    else delete sc.walkOns;
  }

  private exec(cmd: SoundCommand, a: Args, source: Source): unknown {
    switch (cmd) {
      case "status":
        return this.status();
      case "scenes.list":
        return visibleScenes(this.show).map((sc) => ({
          code: sc.code, id: sc.id, name: sc.name, removed: sc.removed || undefined, active: sc.id === this.rt.activeSceneId || undefined,
          next: sc.id === nextSceneFor(this.show, this.rt) || undefined, check: sc.cast.length ? sceneCheckState(this.show, sc) : undefined, checkedBy: sc.checked?.by,
          cast: castWithMics(this.show, sc).map((c) => ({ id: c.char.id, name: c.char.name, mic: c.mic })),
          walkOns: sc.walkOns?.length ? sc.walkOns.map((id) => ({ id, name: charById(this.show, id)?.name ?? id })) : undefined,
          cues: sc.cues.map((q, i) => `Q${i + 1} ${q.label}${q.trigger.kind === "livestage" ? " (LiveStage)" : ""}`),
          levels: sc.levels ? Object.fromEntries(Object.entries(sc.levels).map(([id, db]) => [charById(this.show, id)?.name ?? id, db])) : undefined,
          note: sc.note || undefined,
        }));

      // ---- show running
      case "scene.select": {
        const sc = this.scene(a);
        this.rt.selectedSceneId = sc.id;
        this.dirty.runtime = true;
        return { selected: sc.id };
      }
      case "scene.activate": {
        const sc = this.scene(a);
        if (!sc.cues.length) throw new UserError(`Scene ${sc.code} has no cues`);
        this.applyCue(sc, 0);
        return this.cueResult();
      }
      case "scene.end":
        return this.endScene();
      case "scene.saveLevels":
        return this.saveLevels(this.scene(a));
      case "scene.clearLevels": {
        const sc = this.scene(a);
        delete sc.levels;
        delete sc.levelsAt;
        this.ev.log(`saved levels cleared for scene ${sc.code}`);
        return this.touch();
      }
      case "trims.clear":
        return this.clearTrims(a.character === undefined || a.character === null || a.character === "" ? null : s(a, "character"));
      case "settings.levels":
        if (a.recall !== undefined) this.settings.recallLevels = b(a, "recall");
        this.dirty.settings = true;
        this.ev.log(`saved mic levels ${this.settings.recallLevels ? "recalled" : "not recalled"} when a scene goes live`);
        return { recall: this.settings.recallLevels };
      case "cue.go": {
        const sc = a.scene !== undefined && a.scene !== "" ? this.scene(a) : this.activeScene() ?? this.selectedScene();
        if (!sc) throw new UserError("No scene: pass scene, or activate one first");
        const ref = a.cue;
        let i = -1;
        if (typeof ref === "string" && !/^\d+$/.test(ref)) i = sc.cues.findIndex((q) => q.id === ref || q.label.toLowerCase() === ref.toLowerCase());
        else i = n(a, "cue", 1, 999) - 1;
        if (i < 0 || i >= sc.cues.length) throw new UserError(`Scene ${sc.code} has no cue ${String(ref)} (it has ${sc.cues.length})`);
        this.applyCue(sc, i);
        return this.cueResult();
      }
      case "cue.next": {
        const sc = this.activeScene();
        if (!sc) throw new UserError("No scene is active");
        if (this.rt.cue + 1 >= sc.cues.length) throw new UserError("That was the last cue of the scene");
        this.applyCue(sc, this.rt.cue + 1);
        return this.cueResult();
      }
      case "restore": {
        const sc = this.activeScene();
        if (!sc || this.rt.cue < 0) return { restored: false };
        this.applyCue(sc, this.rt.cue);
        return { restored: true, ...this.cueResult() };
      }
      case "mic": {
        const w = this.who(a);
        const live = b(a, "live");
        this.setMute(w.mic, !live);
        return { mic: w.mic, live };
      }
      case "extras.set": {
        if (!Array.isArray(a.extras)) throw new UserError("extras must be a list of {name, channel}");
        // Checked in full before anything changes: a bad entry must not leave half a list.
        const extras = (a.extras as Args[]).map((x) => ({ id: s(x, "id", false) || uid("ex"), name: s(x, "name").trim().slice(0, 30), channel: Math.round(n(x, "channel", 1, 128)) }));
        if (extras.some((x) => !x.name)) throw new UserError("Every extra channel needs a name");
        this.show.extras = extras;
        if (this.desk.connected) this.askMics();
        if (this.settings.desk.mode === "dry") this.seedDry();
        this.dirty.runtime = true;
        return this.touch();
      }
      case "extra": {
        const x = this.extra(a);
        const ch: DliveChannel = { kind: "input", number: x.channel };
        const st = (this.rt.channels[chKey(ch)] ??= {});
        const dry = this.settings.desk.mode === "dry";
        if (a.live !== undefined) {
          const muted = !b(a, "live");
          if (!dry && !this.desk.write(dliveMute(this.desk.n, ch, muted))) throw new UserError("The desk is not connected");
          st.muted = muted;
        }
        if (a.db !== undefined) {
          const level = dbToLevel(a.db === null || a.db === "-inf" ? -Infinity : n(a, "db", -Infinity, 10));
          if (!dry && !this.desk.write(dliveFader(this.desk.n, ch, level))) throw new UserError("The desk is not connected");
          st.fader = level;
        }
        this.dirty.runtime = true;
        const said = `${x.name} (In ${x.channel})${a.live !== undefined ? (st.muted ? " muted" : " live") : ""}${a.db !== undefined ? ` at ${st.fader ? levelToDb(st.fader).toFixed(1) + " dB" : "−∞"}` : ""}`;
        if (a.live === undefined) this.logSlow(`extra:${x.id}`, said);
        else this.ev.log(said);
        return { id: x.id, live: st.muted === undefined ? null : !st.muted, fader: st.fader ?? null };
      }
      case "level": {
        const w = this.who(a);
        const db = a.db === null || a.db === "-inf" ? -Infinity : n(a, "db", -Infinity, 10);
        const level = this.setLevel(w.mic, db);
        return { mic: w.mic, db: Number.isFinite(levelToDb(level)) ? Math.round(levelToDb(level) * 10) / 10 : null };
      }
      case "fx": {
        const w = this.who(a);
        const p = resolvePreset(this.show, s(a, "preset"));
        if (p === null) throw new UserError(`No effect preset "${s(a, "preset")}" (have: ${this.show.presets.map((x) => x.name).join(", ")})`);
        const amount = a.amount === undefined || a.amount === "" ? (this.rt.fx[w.mic]?.amount ?? "medium") : this.amount(a.amount);
        this.setFx(w.mic, p === "none" ? null : { preset: p.id, amount });
        return { mic: w.mic, fx: this.rt.fx[w.mic] ?? null };
      }
      case "panic":
        return this.panic();
      case "scene.unmuteAll":
        return this.unmuteScene();
      case "desk.reconnect":
        this.desk.reconnect();
        return { ok: true };
      case "desk.refresh":
        this.askDesk();
        return { ok: true };
      case "desk.test": {
        // Only opens and closes a TCP connection: no bytes reach the desk, so it is fine in dry run.
        const host = s(a, "host", false).trim() || this.settings.desk.host;
        const port = a.port === undefined || a.port === null || a.port === "" ? this.settings.desk.port : Math.round(n(a, "port", 1, 65535));
        return testDesk(host, port);
      }

      // ---- building
      case "show.export": {
        const r = writeShowFile(buildShowFile(this.show, this.settings, this.rt.appVersion), s(a, "folder", false) || undefined);
        this.ev.log(`show exported to ${r.path}`);
        return { ...r, name: this.show.name, scenes: this.show.scenes.length, characters: this.show.characters.length };
      }
      case "show.import": {
        let text: string;
        if (typeof a.json === "string") text = a.json;
        else if (typeof a.path === "string" && a.path) {
          try {
            text = readFileSync(a.path, "utf8");
          } catch (e) {
            throw new UserError(`Cannot read ${a.path}: ${e instanceof Error ? e.message : e}`);
          }
        } else throw new UserError("json or path is required");
        const p = parseShowFile(text);
        const summary = summarize(p);
        if (a.dryRun === true) return { dryRun: true, ...summary };
        if (this.rec.recording) throw new UserError("Stop the recording before opening another show");
        if (this.activeScene()) throw new UserError("End the live scene before opening another show");
        const backup = backupShow(this.show);
        placePhotos(p);
        this.replaceShow(p.show);
        // The desk's address only when asked, and always in dry run: opening a show never reaches a desk.
        if (a.desk === true && p.desk) this.exec("settings.desk", { host: p.desk.host, port: p.desk.port, baseChannel: p.desk.baseChannel, mode: "dry" }, source);
        this.ev.log(`opened show “${p.show.name}” (${summary.from}); the previous show is kept in ${backup}`);
        return { ...summary, backup, deskApplied: a.desk === true && !!p.desk };
      }
      case "showpreset.save": {
        const info = saveShowPreset(buildShowFile(this.show, this.settings, this.rt.appVersion), s(a, "name", false));
        this.ev.log(`saved show preset “${info.name}”`);
        return info;
      }
      case "showpreset.list":
        return listShowPresets();
      case "showpreset.recall": {
        const id = s(a, "id");
        const p = parseShowFile(readShowPreset(id));
        const name = listShowPresets().find((x) => x.id === id)?.name ?? id;
        if (this.rec.recording) throw new UserError("Stop the recording before recalling a show preset");
        if (this.activeScene()) throw new UserError("End the live scene before recalling a show preset");
        const backup = backupShow(this.show);
        placePhotos(p);
        this.replaceShow(p.show);
        this.ev.log(`recalled show preset “${name}”; the show before it is kept in ${backup}`);
        return { ...summarize(p), preset: name, backup };
      }
      case "showpreset.remove": {
        removeShowPreset(s(a, "id"));
        return { ok: true };
      }
      case "show.reveal": {
        const dir = DEFAULT_SHOWS_FOLDER;
        mkdirSync(dir, { recursive: true });
        const child = spawn(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [dir], { detached: true, stdio: "ignore" });
        child.on("error", (e) => this.ev.log(`cannot open ${dir}: ${e.message}`));
        child.unref();
        return { folder: dir };
      }
      case "show.rename":
        this.show.name = s(a, "name").slice(0, 80);
        return this.touch();
      case "character.save": {
        const id = s(a, "id", false);
        const existing = id ? charById(this.show, id) : null;
        if (id && !existing) throw new UserError(`No character ${id}`);
        const name = s(a, "name").trim().slice(0, 40);
        if (!name) throw new UserError("name is required");
        const gender = a.gender === "female" ? "female" : a.gender === "male" ? "male" : existing?.gender ?? "male";
        const defaultMic = a.defaultMic === null || a.defaultMic === "" || a.defaultMic === undefined ? (a.defaultMic === undefined ? existing?.defaultMic ?? null : null) : n(a, "defaultMic", 1, this.show.mics.length);
        const palette = a.palette !== undefined ? Math.round(n(a, "palette", 0, AVATAR_PALETTE.length - 1)) : existing?.palette ?? this.show.characters.length % AVATAR_PALETTE.length;
        const actor = a.actor === undefined ? existing?.actor : s(a, "actor", false).trim().slice(0, 80) || undefined;
        const nonSpeaking = a.nonSpeaking === undefined ? !!existing?.nonSpeaking : a.nonSpeaking === true;
        if (existing && nonSpeaking && !existing.nonSpeaking) {
          // Becoming non-speaking takes them off every mic: refused while they are in the live scene's cast (their
          // mic would stay as it is on the desk).
          const live = sceneById(this.show, this.rt.activeSceneId);
          if (live?.cast.includes(existing.id)) throw new UserError(`${existing.name} is in the live scene ${live.code}: end it first, then mark them non-speaking`);
        }
        if (existing) {
          Object.assign(existing, { name, gender, defaultMic, palette });
          // "Use it in every scene": drop the per-scene mics so the new default applies everywhere.
          if (a.applyToScenes === true) for (const sc of this.show.scenes) if (id in sc.mics) {
            delete sc.mics[id];
            sc.micsAt = Date.now();
            sc.checked = null;
          }
          if (actor) existing.actor = actor;
          else delete existing.actor;
          if (nonSpeaking !== !!existing.nonSpeaking) {
            if (nonSpeaking) existing.nonSpeaking = true;
            else delete existing.nonSpeaking;
            // Move them between the scenes' cast (mic'd) and walk-ons (no mic) wherever they are in.
            for (const sc of this.show.scenes) {
              const inCast = sc.cast.includes(existing.id);
              const inWalk = !!sc.walkOns?.includes(existing.id);
              if (!inCast && !inWalk) continue;
              const cast = nonSpeaking ? sc.cast.filter((x) => x !== existing.id) : inCast ? sc.cast : [...sc.cast, existing.id];
              const walk = nonSpeaking ? [...new Set([...(sc.walkOns ?? []), existing.id])] : (sc.walkOns ?? []).filter((x) => x !== existing.id);
              this.setSceneCast(sc, cast, walk);
            }
          }
          if (existing.nonSpeaking) existing.defaultMic = null;
        } else this.show.characters.push({ id: uid("ch"), name, gender, palette, photo: null, thumb: null, defaultMic: nonSpeaking ? null : defaultMic, ...(actor ? { actor } : {}), ...(nonSpeaking ? { nonSpeaking: true as const } : {}) });
        this.touch();
        return { id: existing?.id ?? this.show.characters[this.show.characters.length - 1].id };
      }
      case "character.remove": {
        const id = s(a, "id");
        if (!charById(this.show, id)) throw new UserError(`No character ${id}`);
        this.show.characters = this.show.characters.filter((c) => c.id !== id);
        for (const sc of this.show.scenes) {
          sc.cast = sc.cast.filter((x) => x !== id);
          if (sc.walkOns) this.setWalkOns(sc, sc.walkOns.filter((x) => x !== id));
          delete sc.mics[id];
          for (const q of sc.cues) {
            q.live = q.live.filter((x) => x !== id);
            delete q.fx[id];
          }
        }
        return this.touch();
      }
      case "character.photo": {
        const c = charById(this.show, s(a, "id"));
        if (!c) throw new UserError("No such character");
        c.photo = typeof a.photo === "string" && /^[\w.-]+$/.test(a.photo) ? a.photo : null;
        c.thumb = typeof a.thumb === "string" && a.thumb.startsWith("data:image/") && a.thumb.length < 40000 ? a.thumb : null;
        return this.touch();
      }
      case "scene.add": {
        const name = s(a, "name").trim().slice(0, 80);
        const order = Math.max(0, ...this.show.scenes.map((x) => x.order)) + 1;
        const sc: SoundScene = { id: uid("scene"), code: s(a, "code", false) || String(order), name, order, group: null, source: "local", removed: false, cast: [], mics: {}, micsAt: 0, cues: [], checked: null };
        this.show.scenes.push(sc);
        this.touch();
        return { id: sc.id };
      }
      case "scene.remove": {
        const sc = this.scene(a);
        if (sc.id === this.rt.activeSceneId) throw new UserError("End the scene before deleting it");
        this.show.scenes = this.show.scenes.filter((x) => x !== sc);
        if (this.rt.selectedSceneId === sc.id) this.rt.selectedSceneId = visibleScenes(this.show)[0]?.id ?? null;
        this.dirty.runtime = true;
        return this.touch();
      }
      case "scene.cast": {
        const sc = this.scene(a);
        const ids = Array.isArray(a.cast) ? a.cast.map(String) : null;
        if (!ids) throw new UserError("cast must be a list of character ids");
        const walk = a.walkOns === undefined ? null : Array.isArray(a.walkOns) ? a.walkOns.map(String) : undefined;
        if (walk === undefined) throw new UserError("walkOns must be a list of character ids");
        for (const id of [...ids, ...(walk ?? [])]) if (!charById(this.show, id)) throw new UserError(`No character ${id}`);
        // Non-speaking characters never join the mic'd cast: named in `cast`, they become walk-ons.
        const silent = (id: string) => !!charById(this.show, id)?.nonSpeaking;
        this.setSceneCast(sc, ids.filter((id) => !silent(id)), [...(walk ?? sc.walkOns ?? []), ...ids.filter(silent)]);
        return this.touch();
      }
      case "scene.leave": {
        // One cast member out of one scene (the mic chart page's edit mode, backstage). Not in the live scene:
        // their mic would stay as it is on the desk; the operator does that from Build.
        const sc = this.scene(a);
        const id = s(a, "character");
        if (sc.walkOns?.includes(id)) {
          // A walk-on has no mic: nothing on the desk to worry about, live or not.
          this.ev.log(`${source}: ${charById(this.show, id)?.name ?? id} (non-speaking) taken out of scene ${sc.code}`);
          this.setWalkOns(sc, sc.walkOns.filter((x) => x !== id));
          return this.touch();
        }
        if (!sc.cast.includes(id)) return { unchanged: true };
        if (sc.id === this.rt.activeSceneId) throw new UserError(`Scene ${sc.code} is live: take people out of it on the operator screen`);
        this.ev.log(`${source}: ${charById(this.show, id)?.name ?? id} taken out of scene ${sc.code}`);
        return this.exec("scene.cast", { scene: sc.id, cast: sc.cast.filter((x) => x !== id) }, source);
      }
      case "scene.note": {
        // The crew's note for one scene (backstage notes page, Build). Empty clears it.
        const sc = this.scene(a);
        const text = (typeof a.text === "string" ? a.text : "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trimEnd().slice(0, NOTE_MAX);
        if ((sc.note ?? "") === text) return { unchanged: true };
        if (text.trim()) sc.note = text;
        else delete sc.note;
        this.ev.log(`${source === "backstage" ? "backstage" : source}: note for scene ${sc.code} ${text.trim() ? "changed" : "cleared"}`);
        return this.touch();
      }
      case "scene.resetMics": {
        const sc = this.scene(a);
        const before = this.sceneMics(sc);
        sc.mics = {};
        sc.micsAt = Date.now();
        sc.checked = null;
        this.reapplyIfActive(sc, before);
        return this.touch();
      }
      case "cue.add": {
        const sc = this.scene(a);
        const at = a.at === undefined ? sc.cues.length : Math.round(n(a, "at", 0, sc.cues.length));
        const prev = sc.cues[at - 1];
        const q: Cue = { id: uid("cue"), label: s(a, "label", false).slice(0, 60) || `Cue ${sc.cues.length + 1}`, live: prev ? [...prev.live] : [...sc.cast], fx: prev ? structuredClone(prev.fx) : {}, trigger: { kind: "manual" } };
        sc.cues.splice(at, 0, q);
        if (sc.id === this.rt.activeSceneId && at <= this.rt.cue) this.rt.cue++;
        this.touch();
        return { id: q.id };
      }
      case "cue.update": {
        const sc = this.scene(a);
        const q = this.cue(sc, a);
        if (a.label !== undefined) q.label = s(a, "label").slice(0, 60);
        if (a.live !== undefined) {
          if (!Array.isArray(a.live)) throw new UserError("live must be a list of character ids");
          q.live = [...new Set(a.live.map(String))].filter((id) => sc.cast.includes(id));
        }
        if (a.fx !== undefined) {
          const fx = a.fx && typeof a.fx === "object" ? (a.fx as Record<string, unknown>) : {};
          for (const [id, v] of Object.entries(fx)) {
            if (!sc.cast.includes(id)) throw new UserError(`${id} is not in the cast`);
            if (v === null || v === "none") delete q.fx[id];
            else {
              const o = v as Args;
              const p = resolvePreset(this.show, s(o, "preset"));
              if (!p || p === "none") throw new UserError(`No effect preset ${String(o.preset)}`);
              q.fx[id] = { preset: p.id, amount: o.amount === undefined ? "medium" : this.amount(o.amount) };
            }
          }
        }
        if (a.trigger !== undefined) q.trigger = this.trigger(a.trigger);
        return this.touch();
      }
      case "cue.remove": {
        const sc = this.scene(a);
        const q = this.cue(sc, a);
        const i = sc.cues.indexOf(q);
        sc.cues.splice(i, 1);
        if (sc.id === this.rt.activeSceneId) {
          if (i < this.rt.cue) this.rt.cue--;
          else if (i === this.rt.cue) this.rt.cue = Math.min(this.rt.cue, sc.cues.length - 1);
          this.dirty.runtime = true;
        }
        return this.touch();
      }
      case "cue.move": {
        const sc = this.scene(a);
        const q = this.cue(sc, a);
        const to = Math.round(n(a, "to", 0, sc.cues.length - 1));
        const activeId = sc.id === this.rt.activeSceneId ? sc.cues[this.rt.cue]?.id : null;
        sc.cues.splice(sc.cues.indexOf(q), 1);
        sc.cues.splice(to, 0, q);
        if (activeId) this.rt.cue = sc.cues.findIndex((x) => x.id === activeId);
        return this.touch();
      }
      case "assign": {
        const sc = this.scene(a);
        const id = s(a, "character");
        if (!sc.cast.includes(id)) throw new UserError("That character is not in this scene");
        const mic = Math.round(n(a, "mic", 1, this.show.mics.length));
        if (effectiveMic(this.show, sc, id) === mic) return { unchanged: true };
        const before = this.sceneMics(sc);
        assignMic(this.show, sc, id, mic);
        sc.micsAt = typeof a.at === "number" && a.at > 0 ? a.at : Date.now();
        sc.checked = null;
        this.ev.log(`${source}: ${charById(this.show, id)?.name} on mic ${mic} in scene ${sc.code}`);
        this.reapplyIfActive(sc, before);
        return this.touch();
      }
      case "scene.confirm": {
        const sc = this.scene(a);
        // The phone sends the mic list it was looking at; the check only counts while the scene still matches it.
        const now = micSig(sc.cast, effectiveMics(this.show, sc));
        const sig = typeof a.sig === "string" ? a.sig.slice(0, 2000) : now;
        const by = s(a, "by", false).slice(0, 40) || (source === "backstage" || source === "cloud" ? "Backstage" : "Operator");
        sc.checked = { by, at: typeof a.at === "number" && a.at > 0 ? a.at : Date.now(), sig };
        this.ev.log(sig === now ? `${by} checked the mics for scene ${sc.code}` : `${by} confirmed scene ${sc.code}, but its mics changed meanwhile: not counted`);
        return this.touch();
      }
      case "scene.recheck": {
        const sc = this.scene(a);
        sc.checked = null;
        this.ev.log(`asked backstage to check scene ${sc.code} again`);
        return this.touch();
      }
      case "scene.next": {
        if (a.scene === null || a.scene === undefined || a.scene === "") {
          this.rt.nextSceneId = null;
          this.rt.nextPinned = false;
        } else {
          const sc = this.scene(a);
          if (sc.id === this.rt.activeSceneId) throw new UserError(`Scene ${sc.code} is live already`);
          this.rt.nextSceneId = sc.id;
          this.rt.nextPinned = true;
        }
        this.dirty.runtime = true;
        return { next: nextSceneFor(this.show, this.rt) };
      }
      case "preset.save": {
        const p = (a.preset && typeof a.preset === "object" ? a.preset : a) as Args;
        const clean = migrateShow({ presets: [p] }).presets[0];
        if (!clean.name.trim()) throw new UserError("A preset needs a name");
        const i = this.show.presets.findIndex((x) => x.id === clean.id);
        if (i >= 0) this.show.presets[i] = clean;
        else this.show.presets.push(clean);
        if (this.desk.connected) this.askPreset(clean);
        this.touch();
        return { id: clean.id };
      }
      case "preset.remove": {
        const id = s(a, "id");
        if (Object.values(this.rt.fx).some((f) => f.preset === id)) throw new UserError("That effect is on a mic right now; clear it first");
        this.show.presets = this.show.presets.filter((p) => p.id !== id);
        for (const sc of this.show.scenes) for (const q of sc.cues) for (const [k, f] of Object.entries(q.fx)) if (f.preset === id) delete q.fx[k];
        return this.touch();
      }
      case "mics.set": {
        if (!Array.isArray(a.mics)) throw new UserError("mics must be a list of {n, channel?, dante?}");
        // Every entry checked before any mic changes.
        const changes = (a.mics as Args[]).map((m) => ({
          def: this.show.mics.find((x) => x.n === Math.round(n(m, "n", 1, this.show.mics.length)))!,
          channel: m.channel !== undefined ? Math.round(n(m, "channel", 1, 128)) : undefined,
          dante: m.dante === undefined ? undefined : m.dante === null || m.dante === "" ? null : Math.round(n(m, "dante", 1, 512)),
        }));
        for (const c of changes) {
          if (c.channel !== undefined) c.def.channel = c.channel;
          if (c.dante !== undefined) c.def.dante = c.dante;
        }
        if (this.desk.connected) this.askMics();
        this.configureAudio();
        this.dirty.runtime = true;
        return this.touch();
      }
      case "mics.add": {
        if (this.show.mics.length >= 32) throw new UserError("32 mics is the most the app (and the cloud backstage) handles");
        const channel = Math.round(n(a, "channel", 1, 128));
        const next = this.show.mics.length + 1;
        const mic = { n: next, channel, dante: a.dante === undefined ? next : a.dante === null ? null : Math.round(n(a, "dante", 1, 512)) };
        this.show.mics.push(mic);
        this.configureAudio();
        if (this.desk.connected) this.askMics();
        if (this.settings.desk.mode === "dry") this.seedDry();
        this.dirty.runtime = true;
        this.ev.log(`added mic ${mic.n} on desk input ${channel}`);
        this.touch();
        return { mic: mic.n, channel };
      }
      case "mics.remove": {
        // Only the last one, so the other mic numbers (printed on packs, used in cues) never shift.
        const last = this.show.mics[this.show.mics.length - 1];
        if (!last || this.show.mics.length <= 1) throw new UserError("Keep at least one mic");
        if (a.mic !== undefined && Math.round(n(a, "mic", 1, 32)) !== last.n) throw new UserError(`Only the last mic (${last.n}) can be removed`);
        const active = this.activeScene();
        if (active && castWithMics(this.show, active).some((c) => c.mic === last.n)) throw new UserError(`Mic ${last.n} is in use in the live scene`);
        for (const c of this.show.characters) if (c.defaultMic === last.n) c.defaultMic = null;
        for (const sc of this.show.scenes) for (const [id, m] of Object.entries(sc.mics)) if (m === last.n) delete sc.mics[id];
        this.show.mics.pop();
        this.configureAudio();
        this.pending.delete(last.n);
        this.pendingLevels.delete(last.n);
        delete this.rt.fx[last.n];
        this.dirty.runtime = true;
        this.ev.log(`removed mic ${last.n}`);
        return this.touch();
      }
      case "mics.detect":
        return this.detectMics();
      case "settings.desk": {
        const d = this.settings.desk;
        const was = JSON.stringify([d.host, d.port, d.baseChannel, d.mode]);
        if (a.host !== undefined) d.host = s(a, "host").trim();
        if (a.port !== undefined) d.port = Math.round(n(a, "port", 1, 65535));
        if (a.baseChannel !== undefined) d.baseChannel = Math.round(n(a, "baseChannel", 1, 12));
        if (a.mode !== undefined) {
          if (a.mode !== "desk" && a.mode !== "dry") throw new UserError("mode must be desk or dry");
          d.mode = a.mode;
        }
        // The same desk as before (the mode button pressed again): the link stays up, so what the desk
        // reported must stay too. Forgetting it would leave every mic "unknown" until the next reconnect.
        if (JSON.stringify([d.host, d.port, d.baseChannel, d.mode]) === was) return { ok: true };
        this.rt.channels = {};
        this.rt.sends = {};
        this.rt.desk.host = d.host;
        this.rt.desk.port = d.port;
        // Another desk (or dry run): what was written to the old one is not sent again to this one.
        this.recent.clear();
        this.recentSends.clear();
        this.pendingSends.clear();
        this.recentLevels.clear();
        this.pendingLevels.clear();
        this.desk.configure(d);
        if (d.mode === "dry") this.seedDry();
        this.dirty.settings = true;
        this.dirty.runtime = true;
        return { ok: true };
      }
      case "settings.sync": {
        const sy = this.settings.sync;
        if (a.mode !== undefined) {
          if (a.mode !== "local" && a.mode !== "cloud") throw new UserError("mode must be local or cloud");
          sy.mode = a.mode;
        }
        if (a.lanIp !== undefined) sy.lanIp = a.lanIp ? s(a, "lanIp") : null;
        if (a.cloud && typeof a.cloud === "object") {
          const c = a.cloud as Args;
          for (const k of ["apiKey", "projectId", "databaseURL", "emulatorHost", "hostedUrl"] as const) if (typeof c[k] === "string") sy.cloud[k] = (c[k] as string).trim();
          if (sy.cloud.projectId && !sy.cloud.databaseURL) sy.cloud.databaseURL = `https://${sy.cloud.projectId}-default-rtdb.firebaseio.com`;
        }
        if (a.newJoinKey === true || (sy.mode === "cloud" && !sy.cloud.joinKey)) sy.cloud.joinKey = joinKey();
        this.dirty.settings = true;
        return { ok: true };
      }
      case "settings.micchart": {
        const mc = this.settings.micchart;
        if (a.hostedUrl !== undefined) {
          const u = s(a, "hostedUrl", false).trim();
          if (u && !/^https?:\/\/\S+$/.test(u)) throw new UserError("hostedUrl must start with https://");
          mc.hostedUrl = u.slice(0, 500);
        }
        if (a.computerName !== undefined) mc.computerName = s(a, "computerName", false).trim().slice(0, 60);
        this.dirty.settings = true;
        return { ok: true };
      }
      case "greenroom.set": {
        // From the operator screen or the stage manager's page (backstage role): only how the TV looks.
        this.settings.greenroom = readGreenroom(a, this.settings.greenroom);
        this.dirty.settings = true;
        return this.settings.greenroom;
      }
      case "micchart.status":
        return this.micChartStatus();
      case "micchart.open": {
        const link = this.micChartStatus().open;
        if (!link) throw new UserError("Enter the Firebase project first (Settings → Backstage → Cloud)");
        const child = spawn(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [link], { detached: true, stdio: "ignore" });
        child.on("error", (e) => this.ev.log(`cannot open the mic chart: ${e.message}`));
        child.unref();
        return { url: link };
      }
      case "micchart.push":
        this.chartAllowed("push to");
        return this.micchart.push({ dryRun: a.dryRun === true, overwrite: a.overwrite === true }, (n) => this.micLabel(n));
      case "micchart.pull":
        this.chartAllowed("pull");
        return this.pullChart(a);
      case "settings.network": {
        const net = this.settings.network;
        if (a.oscPort !== undefined) {
          const p = Math.round(n(a, "oscPort", 1024, 65535));
          if (p === Number(process.env.SOUND_HTTP_PORT || 1450)) throw new UserError("That is the app's own web port; pick another");
          net.oscPort = p;
        }
        if (a.oscEnabled !== undefined) net.oscEnabled = b(a, "oscEnabled");
        this.dirty.settings = true;
        this.ev.log(`network control: OSC ${net.oscEnabled ? `on UDP ${net.oscPort}` : "off"}`);
        return this.hooks.restartOsc ? this.hooks.restartOsc().then(() => ({ ...this.rt.osc })) : { ok: true };
      }
      case "settings.photos": {
        const ph = this.settings.photos;
        if (a.enabled !== undefined) ph.enabled = b(a, "enabled");
        if (a.newKey === true) ph.key = joinKey();
        this.dirty.settings = true;
        this.ev.log(`cast photos from phones: ${ph.enabled ? "on" : "off"}${a.newKey === true ? " (new link: the old QR code no longer works)" : ""}`);
        return { enabled: ph.enabled };
      }
      case "settings.deskNames": {
        this.settings.deskNames = b(a, "on");
        if (this.settings.deskNames) this.namesWritten.clear();
        this.dirty.settings = true;
        this.ev.log(`desk channel names: ${this.settings.deskNames ? "follow the cast of the live scene (the desk's own names are saved first)" : "left alone"}`);
        return { on: this.settings.deskNames, saved: this.rt.deskNames.saved, dry: this.settings.desk.mode === "dry" };
      }
      case "desk.restoreNames":
        return this.restoreDeskNames();
      case "settings.remote":
        this.settings.allowRemoteOperator = b(a, "allow");
        this.dirty.settings = true;
        return { ok: true };
      case "import.livestage":
        if (!this.hooks.importLiveStage) throw new UserError("Import is not available");
        return this.hooks.importLiveStage(a);
      case "import.sources":
        return this.hooks.importSources ? this.hooks.importSources() : [];
      case "network.peers":
      case "network.test":
      case "network.add":
      case "network.forget":
      case "network.name":
      case "peer.sendShow":
      case "peer.getShow":
      case "peer.answer":
      case "shader.pair":
      case "shader.answer":
        if (!this.hooks.network) throw new UserError("The show network is off on this computer");
        return this.hooks.network(cmd, a);

      // ---- Dante audio and the recorder
      case "audio.devices":
        return listDevices().catch((e: unknown) => {
          throw new UserError(e instanceof Error ? e.message : String(e));
        });
      case "settings.audio": {
        const au = this.settings.audio;
        if (a.source !== undefined) {
          if (a.source !== "off" && a.source !== "device" && a.source !== "test") throw new UserError("source must be off, device or test");
          if (a.source === "off" && this.rec.recording) throw new UserError("Stop the recording before turning the Dante input off");
          au.source = a.source;
        }
        if (a.device !== undefined) au.device = s(a, "device", false).slice(0, 200);
        if (a.rate !== undefined) {
          const r = Math.round(n(a, "rate", 0, 96000));
          if (r !== 0 && ![44100, 48000, 88200, 96000].includes(r)) throw new UserError("rate must be 0 (the device's own), 44100, 48000, 88200 or 96000");
          au.rate = r;
        }
        if (a.noSignalDb !== undefined) au.noSignalDb = Math.round(n(a, "noSignalDb", -96, -20));
        if (a.feedFollowsMutes !== undefined) {
          au.feedFollowsMutes = b(a, "feedFollowsMutes");
          this.publishSignal();
          this.dirty.runtime = true;
        }
        this.dirty.settings = true;
        this.configureAudio(a.restart === true);
        return { ok: true };
      }
      case "settings.recorder": {
        const r = this.settings.recorder;
        if (a.folder !== undefined) {
          if (this.rec.recording) throw new UserError("Stop the recording before changing the folder");
          r.folder = s(a, "folder", false).trim().slice(0, 1000);
        }
        if (a.preRollMs !== undefined) r.preRollMs = Math.round(n(a, "preRollMs", 0, 2000));
        if (a.postRollMs !== undefined) r.postRollMs = Math.round(n(a, "postRollMs", 0, 2000));
        this.dirty.settings = true;
        this.dirty.runtime = true;
        return { ok: true, folder: this.rec.folder() };
      }
      case "rec.tracks": {
        if (!Array.isArray(a.tracks)) throw new UserError("tracks must be a list of {name, dante}");
        const tracks = (a.tracks as Args[]).map((x) => ({ id: s(x, "id", false) || uid("rt"), name: s(x, "name").trim().slice(0, 30), dante: Math.round(n(x, "dante", 1, 512)) }));
        if (tracks.some((x) => !x.name)) throw new UserError("Every track needs a name");
        this.show.recTracks = tracks;
        this.configureAudio();
        return this.touch();
      }
      case "rec.start":
        return this.rec.start(s(a, "name", false).slice(0, 80) || undefined);
      case "rec.stop":
        return this.rec.stop();
      case "rec.mark": {
        const r = this.rec.mark(s(a, "label", false));
        // The same moment goes to Shader's video recorder too.
        if (this.settings.shader.enabled) this.shader.marker(s(a, "label", false));
        return r;
      }

      // ---- Shader's video recorder
      case "settings.shader": {
        const sh = this.settings.shader;
        if (a.host !== undefined) {
          const h = s(a, "host").trim();
          if (!/^[A-Za-z0-9.\-:]{1,200}$/.test(h)) throw new UserError("host must be a computer name or address, like 192.168.1.20");
          sh.host = h;
          // An address typed by hand ends following a paired Shader by its StageNet id.
          if (a.peerId === undefined) sh.peerId = "";
        }
        if (typeof a.peerId === "string") sh.peerId = a.peerId.slice(0, 64);
        // What Shader allowed comes with a pairing; a key pasted by hand leaves it unknown.
        if (Array.isArray(a.can)) sh.can = a.can.filter((c): c is string => typeof c === "string").slice(0, 8);
        else if (a.key !== undefined || a.can === null) sh.can = null;
        if (a.port !== undefined) sh.port = Math.round(n(a, "port", 1, 65535));
        if (a.key !== undefined) sh.key = s(a, "key", false).trim().slice(0, 500);
        if (a.enabled !== undefined) sh.enabled = b(a, "enabled");
        this.dirty.settings = true;
        this.ev.log(`shader link: ${sh.enabled ? `on, ${sh.host}:${sh.port}${sh.key ? " (with key)" : " (no key)"}` : "off"}`);
        this.shader.configure();
        return { ok: true };
      }
      case "shader.status":
        return this.shader.status();
      case "shader.mark": {
        if (!this.settings.shader.enabled) throw new UserError("The Shader link is off (Settings → General → Shader video recorder)");
        return this.shader.marker(s(a, "label", false));
      }
      case "manual.set": {
        const on = b(a, "on");
        // An app that went out of sync must not be able to hand itself control back.
        if (!on && source !== "ui" && source !== "api") throw new UserError("Only the operator can end Manual takeover");
        if (on !== this.rt.manual.on) {
          this.rt.manual = on ? { on: true, since: Date.now(), ignored: 0, last: null } : { ...this.rt.manual, on: false, since: null };
          this.ev.log(on ? `manual takeover ON (${source}): remote show commands are ignored` : `manual takeover OFF (${source}): following remote commands again (${this.rt.manual.ignored} were ignored)`);
          this.dirty.runtime = true;
        }
        return { ...this.rt.manual };
      }
      case "shader.inputs":
        return this.shader.inputs().catch((e: unknown) => {
          throw new UserError(e instanceof Error ? e.message : String(e));
        });
      case "shader.start": {
        const inputs = Array.isArray(a.inputs) ? a.inputs.map(String) : a.inputs === undefined || a.inputs === "default" ? "default" : null;
        if (!inputs) throw new UserError("inputs must be \"default\" or a list of Shader's input ids");
        return this.shader.startRecording({ inputs, name: s(a, "name", false) }).catch((e: unknown) => {
          throw new UserError(e instanceof Error ? e.message : String(e));
        });
      }
      case "shader.dismiss":
        this.shader.dismissOffer(a.tonight === true);
        return { ok: true };
      case "shader.retry":
        this.shader.kick();
        return { ok: true };
      case "rec.status":
        return this.recStatus();
      case "rec.sessions":
        return this.rec.sessions();
      case "rec.session":
        return this.rec.sessionInfo(s(a, "session", false) || null);
      case "rec.export": {
        const scope = s(a, "scope", false) || "show";
        return this.rec.export({ session: s(a, "session", false) || null, scope, by: a.by === "mic" ? "mic" : "character" });
      }
      case "rec.reveal":
        return this.rec.reveal(s(a, "session", false) || null, s(a, "sub", false) || undefined);
      case "audio.testSignal": {
        if (this.settings.audio.source !== "test") throw new UserError("Only for the test signal (Build → Dante → Test signal)");
        const ch = Math.round(n(a, "channel", 1, 512));
        if (b(a, "on")) this.audio.testOff.delete(ch);
        else this.audio.testOff.add(ch);
        return { channel: ch, on: !this.audio.testOff.has(ch) };
      }
    }
  }

  /** The Dante channels the show needs, from the settings: starts, restarts or stops the audio input. */
  // ---------------------------------------------------------------- mic chart

  /** The chart is never read or written during a show: a live scene or the recorder running stops it. */
  private chartAllowed(what: string) {
    if (this.activeScene()) throw new UserError(`End the live scene first: StageMics does not ${what} the mic chart during a show`);
    if (this.rec.recording) throw new UserError(`Stop the recording first: StageMics does not ${what} the mic chart during a show`);
  }

  /** What a mic is, for the chart: the desk's name for its input when the desk told us ("Drama5", "RP MIC"), else the input. */
  micLabel(n: number) {
    const m = this.show.mics.find((x) => x.n === n);
    if (!m) return `Mic ${n}`;
    return this.rt.channels[`input:${m.channel}`]?.name?.trim() || `desk input ${m.channel}`;
  }

  micChartStatus() {
    const c = this.settings.sync.cloud;
    const mc = this.settings.micchart;
    const links = micChartLinks(c, mc.hostedUrl, this.show.showId, `http://127.0.0.1:${process.env.SOUND_HTTP_PORT || 1450}`);
    const mine = (x: { showId: string; at: number } | null) => (x && x.showId === this.show.showId ? x.at : null);
    return { mics: this.show.mics.map((m) => ({ mic: m.n, input: m.channel, label: this.micLabel(m.n) })), ready: this.micchart.ready(), project: c.projectId || null, emulator: c.emulatorHost || null, url: links?.url ?? null, open: links?.open ?? null, computer: this.micchart.computerName, signedIn: !!mc.uid, pushedAt: mine(mc.pushed), pulledAt: mine(mc.pulled) };
  }

  private async pullChart(a: Args) {
    const chart = await this.micchart.fetch();
    if (!chart) throw new UserError("Nothing to pull yet: push this show to the mic chart first");
    const plan = planPull(this.show, chart);
    const sig = hashText(JSON.stringify([plan.apply, plan.actors]));
    const out = {
      changes: plan.changes.map(describeChange),
      actors: plan.actors.map((x) => `${x.name}: played by ${x.to || "nobody named"}${x.from ? ` (was ${x.from})` : ""}`),
      skipped: plan.skipped,
      invalid: plan.invalid,
      edited: chart.edited ?? null,
      pushed: chart.pushed ?? null,
      sig,
    };
    if (a.dryRun === true) return { dryRun: true, ...out };
    // The network took a while: the show may have started meanwhile.
    this.chartAllowed("pull");
    if (typeof a.sig === "string" && a.sig && a.sig !== sig) throw new UserError("The chart changed since you looked at it: look again before pulling");
    const before = new Map(this.show.scenes.map((sc) => [sc.id, JSON.stringify(effectiveMics(this.show, sc))]));
    for (const x of plan.actors) {
      const c = charById(this.show, x.charId);
      if (!c) continue;
      if (x.to) c.actor = x.to;
      else delete c.actor;
    }
    const now = Date.now();
    for (const sc of this.show.scenes) {
      const mics = plan.apply.sceneMics[sc.id];
      if (mics) sc.mics = { ...mics };
      if (JSON.stringify(effectiveMics(this.show, sc)) !== before.get(sc.id)) {
        sc.micsAt = now;
        sc.checked = null;
      }
    }
    this.touch();
    this.ev.log(`mic chart pulled: ${plan.changes.length} pack change${plan.changes.length === 1 ? "" : "s"} in scenes, ${plan.actors.length} actor name${plan.actors.length === 1 ? "" : "s"}`);
    let stamped = true;
    try {
      await this.micchart.markPulled();
    } catch (e) {
      stamped = false;
      this.ev.log(`mic chart: pulled, but could not mark it pulled in the database: ${e instanceof Error ? e.message : e}`);
    }
    this.queueFlush();
    return { ...out, applied: true, stamped };
  }

  configureAudio(force = false) {
    const channels = [...this.show.mics.map((m) => m.dante), ...this.show.recTracks.map((t) => t.dante)].filter((c): c is number => typeof c === "number");
    this.audio.configure(this.settings.audio, channels, force);
  }

  private onLevels(by: Map<number, number>) {
    if (!by.size) {
      this.rt.meters = null;
      return;
    }
    const mics: Record<string, number> = {};
    for (const m of this.show.mics) if (m.dante != null && by.has(m.dante)) mics[m.n] = Math.round(by.get(m.dante)! * 100) / 100;
    const tracks: Record<string, number> = {};
    for (const t of this.show.recTracks) if (by.has(t.dante)) tracks[t.id] = Math.round(by.get(t.dante)! * 100) / 100;
    this.rt.meters = mics;
    this.ev.meters({ at: Date.now(), mics, tracks, rec: this.rec.pulse() });
  }

  private recStatus() {
    const r = this.rt.rec;
    const p = this.rec.pulse();
    return {
      recording: r.state === "recording",
      session: r.session,
      seconds: p && p.rate ? Math.round(p.pos / p.rate) : null,
      lastWriteSecondsAgo: p && p.writeAgo !== null ? Math.round(p.writeAgo / 100) / 10 : null,
      writingNow: r.open.map((o) => ({ track: o.name, mic: o.mic })),
      segments: r.segments,
      audio: { status: this.rt.audio.status, device: this.rt.audio.device, rate: this.rt.audio.rate, error: this.rt.audio.error, gaps: this.rt.audio.gaps, silent: this.rt.audio.silent || undefined },
      diskFreeGB: r.disk ? Math.round((r.disk.free / 1024 ** 3) * 10) / 10 : null,
      warnings: r.warnings,
      error: r.error,
      resumed: r.resumed,
      exports: r.exports,
      folder: r.folder,
    };
  }

  // ---------------------------------------------------------------- lookups

  private scene(a: Args): SoundScene {
    const ref = s(a, "scene");
    const sc = resolveScene(this.show, ref);
    if (!sc) throw new UserError(`No scene "${ref}"`);
    return sc;
  }
  private cue(sc: SoundScene, a: Args): Cue {
    const id = s(a, "cue");
    const q = sc.cues.find((x) => x.id === id) ?? (/^\d+$/.test(id) ? sc.cues[Number(id) - 1] : undefined);
    if (!q) throw new UserError(`Scene ${sc.code} has no cue ${id}`);
    return q;
  }
  private who(a: Args) {
    const w = resolveWho(this.show, this.activeScene() ?? this.selectedScene(), s(a, "who"));
    if (!w) throw new UserError(`No mic or character "${String(a.who)}"`);
    return w;
  }
  private amount(v: unknown): FxAmount {
    const x = String(v).toLowerCase();
    if (!(FX_AMOUNTS as string[]).includes(x)) throw new UserError("amount must be light, medium or full");
    return x as FxAmount;
  }
  private trigger(v: unknown): CueTrigger {
    const t = (v && typeof v === "object" ? v : {}) as Args;
    if (t.kind === "livestage") return { kind: "livestage", at: typeof t.at === "string" ? t.at.slice(0, 16) : "" };
    if (t.kind === "manual" || v === "manual") return { kind: "manual" };
    throw new UserError("trigger must be {kind: manual} or {kind: livestage, at}");
  }
  activeScene() {
    return sceneById(this.show, this.rt.activeSceneId);
  }
  /** An extra channel by id, name ("Dante 1", case-insensitive) or desk input number. */
  private extra(a: Args) {
    const ref = String(a.extra ?? "").trim().toLowerCase();
    const x = this.show.extras.find((e) => e.id === ref || e.name.toLowerCase() === ref || String(e.channel) === ref);
    if (!x) throw new UserError(`No extra channel ${String(a.extra)} (have: ${this.show.extras.map((e) => e.name).join(", ") || "none"})`);
    return x;
  }
  selectedScene() {
    return sceneById(this.show, this.rt.selectedSceneId);
  }
  private touch() {
    this.show.updatedAt = Date.now();
    this.watchedSet = null;
    this.dirty.show = true;
    return { ok: true };
  }
  private cueResult() {
    const sc = this.activeScene();
    return { scene: sc?.id ?? null, code: sc?.code, cue: this.rt.cue + 1, label: sc?.cues[this.rt.cue]?.label ?? null, next: sc?.cues[this.rt.cue + 1]?.label ?? null };
  }

  // ---------------------------------------------------------------- show running

  private applyCue(sc: SoundScene, i: number) {
    // Two cast members on one mic (a backstage mix-up): one target per mic, and the one the cue wants live
    // wins, with its effect (otherwise the muted one's "no effect" would clear the live one's).
    const byMic = new Map<number, ReturnType<typeof cueTargets>[number]>();
    for (const t of cueTargets(this.show, sc, i)) {
      const had = byMic.get(t.mic);
      if (!had || (t.live && !had.live)) byMic.set(t.mic, t);
    }
    const targets = [...byMic.values()];
    const mine = new Set(targets.map((t) => t.mic));
    // Leaving another scene: its mics that this scene does not use are muted and lose their effects. How far
    // the operator moved its cast from their saved levels is read first, before any fader moves.
    const prev = this.activeScene();
    const entering = !prev || prev.id !== sc.id;
    if (prev && entering) this.updateTrims(prev);
    if (prev && prev.id !== sc.id) {
      for (const id of prev.cast) {
        const m = effectiveMic(this.show, prev, id);
        if (m != null && !mine.has(m)) this.setMute(m, true);
      }
      for (const m of Object.keys(this.rt.fx).map(Number)) if (!mine.has(m)) this.setFx(m, null);
    }
    for (const t of targets) if (!t.live) this.setMute(t.mic, true);
    // Saved levels only when the scene goes live, after the mutes: later cues leave the operator's rides alone.
    if (entering) this.recallLevels(sc, targets);
    for (const t of targets) this.setFx(t.mic, t.fx);
    for (const t of targets) if (t.live) this.setMute(t.mic, false);
    if (entering) {
      // The scene backstage was checking went live (or another did): backstage moves on to the one after it.
      if (!this.rt.nextPinned || this.rt.nextSceneId === sc.id) {
        this.rt.nextSceneId = null;
        this.rt.nextPinned = false;
      }
    }
    this.rt.activeSceneId = sc.id;
    this.rt.selectedSceneId = sc.id;
    this.rt.cue = i;
    this.dirty.runtime = true;
  }

  /**
   * The live scene's mics were swapped: the people moved, so the mics follow the cue again (mutes first).
   * Mics nobody in the scene wears any more are muted.
   */
  private reapplyIfActive(sc: SoundScene, before: Set<number>) {
    if (sc.id !== this.rt.activeSceneId || this.rt.cue < 0) return;
    this.ev.log(`mics changed in the live scene ${sc.code}: re-applying Q${this.rt.cue + 1}`);
    const now = this.sceneMics(sc);
    for (const m of before) {
      if (now.has(m)) continue;
      this.setMute(m, true);
      if (this.rt.fx[m]) this.setFx(m, null);
    }
    this.applyCue(sc, this.rt.cue);
  }

  private sceneMics(sc: SoundScene): Set<number> {
    const out = new Set<number>();
    for (const id of sc.cast) {
      const m = effectiveMic(this.show, sc, id);
      if (m != null) out.add(m);
    }
    return out;
  }

  private endScene() {
    const sc = this.activeScene();
    if (!sc) return { ended: null };
    this.updateTrims(sc);
    const mics = new Set<number>();
    for (const id of sc.cast) {
      const m = effectiveMic(this.show, sc, id);
      if (m != null) mics.add(m);
    }
    for (const m of mics) this.setMute(m, true);
    for (const m of Object.keys(this.rt.fx).map(Number)) this.setFx(m, null);
    this.rt.activeSceneId = null;
    this.rt.cue = -1;
    this.dirty.runtime = true;
    return { ended: sc.id, muted: [...mics] };
  }

  // ---------------------------------------------------------------- saved levels and tonight's trims

  /** Save levels: each cast member's fader as the desk reports it now, per character. */
  private saveLevels(sc: SoundScene) {
    if (this.settings.desk.mode === "desk" && !this.desk.connected) throw new UserError("The desk is not connected: its fader levels are not known");
    const levels: Record<string, number> = {};
    const skipped: string[] = [];
    for (const id of sc.cast) {
      const fader = charFader(this.show, this.rt, sc, id);
      if (fader === undefined) skipped.push(charById(this.show, id)?.name ?? id);
      else levels[id] = clampLevelDb(levelToDb(fader));
    }
    if (!Object.keys(levels).length) throw new UserError(sc.cast.length ? "The desk has not reported these mics' faders yet" : `Scene ${sc.code} has no cast`);
    sc.levels = levels;
    sc.levelsAt = Date.now();
    // In the live scene the saved level is now what is heard: no trim against it for these people.
    if (sc.id === this.rt.activeSceneId) for (const id of Object.keys(levels)) delete this.rt.trims[id];
    this.dirty.runtime = true;
    const named = Object.entries(levels).map(([id, db]) => `${charById(this.show, id)?.name ?? id} ${fmtDb(db)}`);
    this.ev.log(`levels saved for scene ${sc.code}: ${named.join(", ")}${skipped.length ? ` (not known: ${skipped.join(", ")})` : ""}`);
    this.touch();
    return { scene: sc.id, saved: Object.fromEntries(Object.entries(levels).map(([id, db]) => [charById(this.show, id)?.name ?? id, db])), skipped };
  }

  /**
   * Leaving a scene: for each cast member with a saved level there, how far their fader is from it now becomes
   * their trim for the next scenes (small moves are none). A fader pulled right down or unknown changes nothing.
   */
  private updateTrims(left: SoundScene) {
    if (!this.settings.recallLevels || !left.levels) return;
    const said: string[] = [];
    for (const id of left.cast) {
      const mic = effectiveMic(this.show, left, id);
      // A recall that never reached the desk: what it reports is not the operator's doing.
      if (mic == null || this.pendingLevels.has(mic)) continue;
      const t = trimFrom(charFader(this.show, this.rt, left, id), left.levels[id]);
      if (t === null || t === (this.rt.trims[id] ?? 0)) continue;
      if (t === 0) delete this.rt.trims[id];
      else this.rt.trims[id] = t;
      said.push(`${charById(this.show, id)?.name ?? id} ${t ? fmtDb(t) + " dB" : "none"}`);
    }
    if (said.length) {
      this.dirty.runtime = true;
      this.ev.log(`trims after scene ${left.code}: ${said.join(", ")}`);
    }
  }

  /** A scene goes live: each cast member with a saved level gets it plus their trim (one target per mic). */
  private recallLevels(sc: SoundScene, targets: MicTarget[]) {
    if (!this.settings.recallLevels || !sc.levels) return;
    const said: string[] = [];
    for (const t of targets) {
      const saved = sc.levels[t.charId];
      if (saved === undefined) continue;
      const trim = saved <= -54 ? 0 : this.rt.trims[t.charId] ?? 0;
      // A trim never turns a mic off: it stops at the fader's lowest step.
      const level = saved <= -54 ? 0 : Math.max(1, dbToLevel(Math.min(10, saved + trim)));
      this.writeLevel(t.mic, level);
      said.push(`${charById(this.show, t.charId)?.name ?? t.charId} ${fmtDb(levelToDb(level))}${trim ? ` (${fmtDb(saved)} ${fmtDb(trim)})` : ""}`);
    }
    if (said.length) this.ev.log(`levels for scene ${sc.code}: ${said.join(", ")}`);
  }

  /** Forget tonight's trims (one character or all); anyone in the live scene with a saved level goes back to it. */
  private clearTrims(ref: string | null) {
    let ids: string[];
    if (ref === null) ids = Object.keys(this.rt.trims);
    else {
      const c = charById(this.show, ref) ?? this.show.characters.find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!c) throw new UserError(`No character "${ref}"`);
      ids = [c.id];
    }
    const sc = this.activeScene();
    const reset: string[] = [];
    if (sc?.levels && this.settings.recallLevels) {
      const targets = cueTargets(this.show, sc, Math.max(0, this.rt.cue)).filter((t) => (ref === null || ids.includes(t.charId)) && sc.levels![t.charId] !== undefined);
      for (const t of targets) {
        const saved = sc.levels[t.charId];
        // Only someone moved off their saved level (a fader pulled right down stays down).
        if (!trimFrom(charFader(this.show, this.rt, sc, t.charId), saved)) continue;
        this.writeLevel(t.mic, dbToLevel(saved));
        reset.push(charById(this.show, t.charId)?.name ?? t.charId);
      }
    }
    const cleared = ids.filter((id) => this.rt.trims[id] !== undefined);
    for (const id of ids) delete this.rt.trims[id];
    this.dirty.runtime = true;
    this.ev.log(`trims cleared${ref ? ` for ${charById(this.show, ids[0])?.name}` : ""}${reset.length ? `; back to the saved level: ${reset.join(", ")}` : ""}`);
    return { cleared: cleared.map((id) => charById(this.show, id)?.name ?? id), reset };
  }

  /** A fader for a recall: waits for the desk like a mute when the link is down. Callers log. */
  private writeLevel(mic: number, level: number) {
    const ch = micInput(this.show, mic);
    if (!ch) return;
    const st = (this.rt.channels[chKey(ch)] ??= {});
    this.dirty.runtime = true;
    if (this.settings.desk.mode === "dry") {
      st.fader = level;
      return;
    }
    if (st.fader === level && this.desk.connected && !this.pendingLevels.has(mic)) return;
    if (this.desk.write(dliveFader(this.desk.n, ch, level))) {
      st.fader = level;
      this.pendingLevels.delete(mic);
      this.recentLevels.set(mic, { level, at: Date.now() });
    } else if (!this.desk.readOnly) {
      this.pendingLevels.set(mic, level);
      this.ev.log(`desk not connected: mic ${mic} level ${fmtDb(levelToDb(level))} waits for the desk`);
    }
  }

  /** Mute every mic, now. Works with the desk down too (the mutes go out the moment it is back). */
  panic() {
    for (const m of this.show.mics) {
      try {
        this.setMute(m.n, true);
      } catch (e) {
        this.ev.log(`panic: mic ${m.n}: ${e instanceof Error ? e.message : e}`);
      }
    }
    this.dirty.runtime = true;
    this.queueFlush();
    return { muted: this.show.mics.map((m) => m.n) };
  }

  /** Unmute every cast member's mic in the live scene (the opposite of panic, for the scene on stage). */
  private unmuteScene() {
    const sc = this.activeScene();
    if (!sc) throw new UserError("No scene is live: activate one first");
    const mics = [...new Set(Object.values(effectiveMics(this.show, sc)))].sort((x, y) => x - y);
    for (const m of mics) this.setMute(m, false);
    this.ev.log(`unmute scene ${sc.code}: mics ${mics.join(", ") || "none"}`);
    this.dirty.runtime = true;
    this.queueFlush();
    return { scene: sc.id, unmuted: mics };
  }

  setMute(mic: number, muted: boolean) {
    const ch = micInput(this.show, mic);
    if (!ch) throw new UserError(`No mic ${mic}`);
    const key = chKey(ch);
    const st = (this.rt.channels[key] ??= {});
    if (this.settings.desk.mode === "dry") {
      st.muted = muted;
    } else if (this.desk.write(dliveMute(this.desk.n, ch, muted))) {
      // The desk does not echo our own changes back, so take it as done.
      st.muted = muted;
      this.pending.delete(mic);
      this.recent.set(mic, { muted, at: Date.now() });
    } else {
      this.pending.set(mic, muted);
      this.ev.log(`desk not connected: mic ${mic} ${muted ? "mute" : "unmute"} waits for the desk`);
    }
    this.dirty.runtime = true;
  }

  /** Move a mic's desk fader (dB, −inf at or below −54, +10 max). Returns the level byte sent. */
  setLevel(mic: number, db: number): number {
    const ch = micInput(this.show, mic);
    if (!ch) throw new UserError(`No mic ${mic}`);
    const level = dbToLevel(db);
    const st = (this.rt.channels[chKey(ch)] ??= {});
    // The operator's move is newer than any recalled level still waiting to go out again.
    this.pendingLevels.delete(mic);
    this.recentLevels.delete(mic);
    if (this.settings.desk.mode === "dry") st.fader = level;
    else if (this.desk.write(dliveFader(this.desk.n, ch, level))) st.fader = level;
    else throw new UserError("The desk is not connected: the level was not changed");
    this.dirty.runtime = true;
    return level;
  }

  /** Put an effect on a mic (null clears it), fading its sends. */
  setFx(mic: number, choice: FxChoice | null) {
    const from = micInput(this.show, mic);
    if (!from) return;
    const preset = choice ? presetById(this.show, choice.preset) : null;
    const old = this.rt.fx[mic] ? presetById(this.show, this.rt.fx[mic].preset) : null;
    const bases = (this.bases[mic] ??= {});
    const targets = new Map<string, { to: DliveChannel; level: number }>();
    if (preset && choice) {
      for (const snd of preset.sends) {
        const to: DliveChannel = { kind: snd.kind, number: snd.number };
        targets.set(sendKey(from, to), { to, level: dbToLevel(sendDb(snd.db, choice.amount)) });
      }
    }
    for (const [key, t] of targets) {
      if (bases[key] === undefined) bases[key] = this.fades.get(key)?.end ?? this.rt.sends[key] ?? 0;
      this.fadeSend(mic, from, t.to, t.level, preset!.fadeIn);
    }
    for (const key of Object.keys(bases)) {
      if (targets.has(key)) continue;
      const to = parseChannel(key.split(">")[1]);
      if (to) this.fadeSend(mic, from, to, bases[key], old?.fadeOut ?? preset?.fadeOut ?? 1, () => {
        // Back at the old level and nothing took the send over meanwhile: forget the base.
        if (!this.currentTargets(mic).has(key)) delete this.bases[mic]?.[key];
      });
    }
    if (choice && preset) this.rt.fx[mic] = { ...choice };
    else delete this.rt.fx[mic];
    this.dirty.runtime = true;
  }

  private currentTargets(mic: number): Set<string> {
    const from = micInput(this.show, mic);
    const f = this.rt.fx[mic];
    const p = f ? presetById(this.show, f.preset) : null;
    return new Set(from && p ? p.sends.map((x) => sendKey(from, { kind: x.kind, number: x.number })) : []);
  }

  private fadeSend(mic: number, from: DliveChannel, to: DliveChannel, level: number, seconds: number, done?: () => void) {
    const key = sendKey(from, to);
    const start = this.rt.sends[key] ?? 0;
    const dur = Math.max(0, seconds) * 1000;
    if (dur === 0 || start === level) {
      this.fades.delete(key);
      this.writeSend(from, to, level);
      done?.();
      return;
    }
    this.fades.set(key, { from, to, start, end: level, t0: Date.now(), dur, last: start, mic });
    if (done) this.fadeDone.set(key, done);
    else this.fadeDone.delete(key);
    if (!this.fadeTimer) this.fadeTimer = setInterval(() => this.tickFades(), FADE_TICK_MS);
  }
  private fadeDone = new Map<string, () => void>();

  private tickFades() {
    const now = Date.now();
    let finished = false;
    for (const [key, f] of this.fades) {
      const k = Math.min(1, (now - f.t0) / f.dur);
      const lv = Math.round(f.start + (f.end - f.start) * k);
      if (lv !== f.last || k >= 1) {
        f.last = lv;
        try {
          this.writeSend(f.from, f.to, lv);
        } catch (e) {
          this.ev.log(`fade: ${e instanceof Error ? e.message : e}`);
        }
      }
      if (k >= 1) {
        finished = true;
        this.fades.delete(key);
        const d = this.fadeDone.get(key);
        this.fadeDone.delete(key);
        d?.();
      }
    }
    if (!this.fades.size && this.fadeTimer) {
      clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
    // The desk gets every step; the screens (a full state patch each) a few times a second and the last step.
    if (finished || !this.fades.size || now - this.fadePublishedAt >= FADE_PUBLISH_MS) {
      this.fadePublishedAt = now;
      this.dirty.runtime = true;
      this.queueFlush();
    }
  }
  private fadePublishedAt = 0;

  /** Callers mark the runtime dirty (a fade only now and then, see tickFades). */
  private writeSend(from: DliveChannel, to: DliveChannel, level: number) {
    const key = sendKey(from, to);
    if (this.settings.desk.mode === "dry") {
      this.rt.sends[key] = level;
    } else if (this.desk.write(dliveSendLevel(this.desk.n, from, to, level))) {
      this.rt.sends[key] = level;
      this.pendingSends.delete(key);
      this.recentSends.set(key, { from, to, level, at: Date.now() });
    } else if (!this.desk.readOnly) {
      // The link is down: the last level wanted goes out when it is back (see onDeskConnected).
      this.pendingSends.set(key, { from, to, level });
    }
  }

  /** A log line for something that repeats many times a second: at most one a second per key, and the last one. */
  private logSlow(key: string, msg: string) {
    const now = Date.now();
    if (this.slowLogs.size > 200) {
      for (const e of this.slowLogs.values()) if (e.timer) clearTimeout(e.timer);
      this.slowLogs.clear();
    }
    const e = this.slowLogs.get(key);
    if (!e || (!e.timer && now - e.at >= 1000)) {
      this.slowLogs.set(key, { at: now, msg: null, timer: null });
      this.ev.log(msg);
      return;
    }
    e.msg = msg;
    e.timer ??= setTimeout(() => {
      e.timer = null;
      e.at = Date.now();
      if (e.msg) this.ev.log(e.msg);
      e.msg = null;
    }, Math.max(0, Math.min(1000, e.at + 1000 - now)));
    e.timer.unref?.();
  }

  // ---------------------------------------------------------------- desk channel names after the cast

  private stashInfo() {
    const n = this.nameStash ? Object.keys(this.nameStash.names).length : 0;
    return { saved: n, host: n ? this.nameStash!.host : null };
  }

  /**
   * Settings.deskNames: each mic's desk channel is named after who wears it in the live scene; a mic nobody in
   * the scene wears gets the desk's own name back. Never in dry run
   * (nothing to rename) and never before the desk reported the channel's own name, which is saved to disk first,
   * so it can always be put back. Writes only when the name it wants changed: a rename on the surface stays
   * until the mic changes hands.
   */
  private syncDeskNames() {
    if (this.settings.desk.mode !== "desk" || !this.desk.connected || this.desk.readOnly) return;
    const sc = this.activeScene();
    if (!sc) return;
    const host = this.settings.desk.host;
    if (this.nameStash && this.nameStash.host !== host && Object.keys(this.nameStash.names).length) {
      this.logSlow("desknames:host", `desk names: the saved names belong to the desk at ${this.nameStash.host}; put them back there first (Settings → Desk & mics)`);
      return;
    }
    const writes: { channel: number; label: string }[] = [];
    let stashed = false;
    for (const m of this.show.mics) {
      const h = holderOf(this.show, sc, m.n);
      // Worn by someone in the scene: their name. Nobody in it: the desk's own name again, if it was changed.
      const label = h?.inCast ? deskLabel(h.char.name) : (this.nameStash?.names[String(m.channel)] ?? "");
      if (!label || this.namesWritten.get(m.channel) === label) continue;
      const own = this.rt.channels[`input:${m.channel}`]?.name;
      if (own === undefined) continue; // not read from the desk yet
      if (!h?.inCast) {
        if (own === label) this.namesWritten.set(m.channel, label);
        else writes.push({ channel: m.channel, label });
        continue;
      }
      const stash = (this.nameStash ??= { host, names: {} });
      if (!(String(m.channel) in stash.names)) {
        if (own === label) {
          this.namesWritten.set(m.channel, label);
          continue;
        }
        stash.names[String(m.channel)] = own;
        stashed = true;
      }
      if (own === label) this.namesWritten.set(m.channel, label);
      else writes.push({ channel: m.channel, label });
    }
    // The desk's own names are on disk before anything is renamed (throws, so nothing is written, if they cannot be).
    if (stashed) {
      saveDeskNames(this.nameStash);
      this.rt.deskNames = this.stashInfo();
      this.dirty.runtime = true;
    }
    for (const w of writes) {
      if (!this.desk.write(dliveSetName(this.desk.n, { kind: "input", number: w.channel }, w.label))) return;
      this.namesWritten.set(w.channel, w.label);
      (this.rt.channels[`input:${w.channel}`] ??= {}).name = w.label;
      this.dirty.runtime = true;
    }
    if (writes.length) {
      this.logSlow("desknames:write", `desk names: ${writes.map((w) => `In ${w.channel} → ${w.label}`).join(", ")}`);
      this.queueFlush();
    }
  }

  /** Put the desk's own channel names back (and stop renaming). */
  private restoreDeskNames() {
    if (this.settings.deskNames) {
      this.settings.deskNames = false;
      this.dirty.settings = true;
    }
    const stash = this.nameStash;
    if (!stash || !Object.keys(stash.names).length) return { restored: 0, left: 0 };
    if (this.settings.desk.mode !== "desk") throw new UserError("Connect to the desk first (Settings → Desk & mics): the saved names go back to the dLive");
    if (stash.host !== this.settings.desk.host) throw new UserError(`These names came from the desk at ${stash.host}: connect to that desk to put them back`);
    if (!this.desk.connected || this.desk.readOnly) throw new UserError("The desk is not connected");
    let restored = 0;
    for (const [ch, name] of Object.entries(stash.names)) {
      if (!this.desk.write(dliveSetName(this.desk.n, { kind: "input", number: Number(ch) }, name))) break;
      (this.rt.channels[`input:${ch}`] ??= {}).name = name;
      delete stash.names[ch];
      restored++;
    }
    this.namesWritten.clear();
    saveDeskNames(stash);
    this.rt.deskNames = this.stashInfo();
    this.dirty.runtime = true;
    const left = Object.keys(stash.names).length;
    this.ev.log(`desk names: put ${restored} back${left ? `, ${left} still saved (the desk went away)` : ""}`);
    return { restored, left };
  }

  // ---------------------------------------------------------------- the desk

  private onDeskStatus(st: DeskStatus, err: string | null) {
    const d = this.rt.desk;
    // Back from a lost link: the desk may have other names now (a scene recalled while we were away).
    if (st === "connected" && d.status !== "connected") this.namesWritten.clear();
    if (d.status === "connected" && st !== "connected") this.requeueRecent();
    if (d.status !== st) d.since = Date.now();
    d.status = st;
    d.error = err;
    if (st !== "connected") d.queried = false;
    this.dirty.runtime = true;
    this.queueFlush();
  }

  /**
   * The link dropped: mic changes written shortly before may have died with it (the desk is only found
   * silent after ~13 s). They wait like any change made while the desk is away and go out again when it is
   * back; sending a mute or unmute the desk already has changes nothing.
   */
  private requeueRecent() {
    const since = Date.now() - RESEND_WINDOW_MS;
    const again: string[] = [];
    for (const [mic, w] of this.recent) {
      if (w.at < since || this.pending.has(mic) || !micInput(this.show, mic)) continue;
      this.pending.set(mic, w.muted);
      again.push(`${mic} ${w.muted ? "mute" : "unmute"}`);
    }
    this.recent.clear();
    if (again.length) this.ev.log(`desk link lost: the last mic changes (${again.join(", ")}) go out again when it is back, in case they did not arrive`);
    // The same for effect send levels written in that time (a fade that was running keeps overwriting its own).
    for (const [key, w] of this.recentSends) if (w.at >= since && !this.pendingSends.has(key)) this.pendingSends.set(key, { from: w.from, to: w.to, level: w.level });
    this.recentSends.clear();
    for (const [mic, w] of this.recentLevels) if (w.at >= since && !this.pendingLevels.has(mic) && micInput(this.show, mic)) this.pendingLevels.set(mic, w.level);
    this.recentLevels.clear();
  }

  private onDeskConnected() {
    // What the operator asked for while the desk was away goes out first, then we ask what the desk has.
    // Mutes, then recalled levels, then unmutes: a mic never gets louder while it is open.
    const waitingMutes = [...this.pending];
    for (const [mic, muted] of waitingMutes) {
      if (!muted) continue;
      this.ev.log(`desk back: sending mic ${mic} mute from while it was away`);
      this.setMute(mic, true);
    }
    const levels = [...this.pendingLevels];
    if (levels.length) {
      this.ev.log(`desk back: sending ${levels.length} saved level${levels.length === 1 ? "" : "s"} from while it was away`);
      for (const [mic, level] of levels) this.writeLevel(mic, level);
    }
    for (const [mic, muted] of waitingMutes) {
      if (muted || this.pending.get(mic) !== false) continue;
      this.ev.log(`desk back: sending mic ${mic} unmute from while it was away`);
      this.setMute(mic, false);
    }
    // Effect sends that could not be written while it was away (an effect cleared, a fade's last step).
    const waiting = [...this.pendingSends.values()];
    if (waiting.length) {
      this.ev.log(`desk back: sending ${waiting.length} effect send level${waiting.length === 1 ? "" : "s"} from while it was away`);
      this.pendingSends.clear();
      for (const w of waiting) this.writeSend(w.from, w.to, w.level);
    }
    for (const [mic, f] of Object.entries(this.rt.fx)) {
      const from = micInput(this.show, Number(mic));
      const p = presetById(this.show, f.preset);
      if (from && p) for (const snd of p.sends) this.desk.write(dliveSendLevel(this.desk.n, from, { kind: snd.kind, number: snd.number }, dbToLevel(sendDb(snd.db, f.amount))));
    }
    this.askDesk();
  }

  /** Ask the desk for the names and mutes of every mic channel, and what effect presets use. Read-only. */
  askDesk() {
    if (!this.desk.connected) return;
    this.askMics();
    const seen = new Set<string>();
    for (const p of this.show.presets) this.askPreset(p, seen);
    this.rt.desk.queried = true;
  }

  private askMics() {
    const q: number[][] = [];
    for (const m of this.show.mics) {
      const ch: DliveChannel = { kind: "input", number: m.channel };
      q.push(dliveGetName(this.desk.n, ch), dliveGetMute(this.desk.n, ch), dliveGetFader(this.desk.n, ch));
    }
    for (const x of this.show.extras) {
      const ch: DliveChannel = { kind: "input", number: x.channel };
      q.push(dliveGetName(this.desk.n, ch), dliveGetMute(this.desk.n, ch), dliveGetFader(this.desk.n, ch));
    }
    this.desk.askMany(q);
  }

  private askPreset(p: EffectPreset, seen = new Set<string>()) {
    const nn = this.desk.n;
    const all: number[][] = [];
    const q = { push: (...m: number[][]) => all.push(...m.filter((x) => !seen.has(x.join()) && seen.add(x.join()))) };
    for (const ch of presetChannels(p)) {
      q.push(dliveGetName(nn, ch));
      if (ch.kind !== "monoFxSend" && ch.kind !== "stereoFxSend") q.push(dliveGetMute(nn, ch), dliveGetFader(nn, ch));
    }
    for (const m of this.show.mics) for (const snd of p.sends) q.push(dliveGetSendLevel(nn, { kind: "input", number: m.channel }, { kind: snd.kind, number: snd.number }));
    this.desk.askMany(all);
  }

  private async detectMics() {
    if (this.settings.desk.mode === "dry") throw new UserError("Connect to the desk first (Desk mode, not dry run)");
    if (!this.desk.connected) throw new UserError("The desk is not connected");
    const q: number[][] = [];
    for (let i = 1; i <= 128; i++) q.push(dliveGetName(this.desk.n, { kind: "input", number: i }));
    this.desk.askMany(q);
    await new Promise((r) => setTimeout(r, 1800));
    const names: Record<number, string> = {};
    for (let i = 1; i <= 128; i++) {
      const nm = this.rt.channels[`input:${i}`]?.name;
      if (nm) names[i] = nm;
    }
    const found = detectMicsFromNames(names, this.show.mics.length);
    const changed: { mic: number; channel: number; name: string }[] = [];
    for (const [mic, channel] of Object.entries(found)) {
      const def = this.show.mics.find((m) => m.n === Number(mic));
      if (def && def.channel !== channel) {
        def.channel = channel;
        changed.push({ mic: Number(mic), channel, name: names[channel] });
      }
    }
    if (changed.length) {
      this.touch();
      this.askMics();
    }
    this.dirty.runtime = true;
    this.queueFlush();
    return { found: Object.keys(found).length, changed, namesRead: Object.keys(names).length };
  }

  private onDeskEvent(e: DliveEvent) {
    if (e.type === "scene") {
      // A desk scene can carry channel names: write the cast's names again.
      this.namesWritten.clear();
      this.queueFlush();
      this.ev.log(`desk recalled scene ${e.scene}`);
      return;
    }
    // The desk reports every change on every channel, and during a show someone rides its faders all the
    // time. Only the channels this app shows or uses are news: the rest must not reach the screens (a whole
    // state patch each), the recorder or the disk.
    const w = this.watched();
    if (e.type === "send") {
      if (!w.mics.has(chKey(e.from))) return;
      const key = sendKey(e.from, e.to);
      // Our own fade owns this send for now; the desk's report of an older step is not news.
      if (!this.fades.has(key)) this.rt.sends[key] = e.level;
    } else {
      const key = chKey(e.channel);
      if (!w.all.has(key)) {
        // Names of the other inputs are kept for "Detect from desk" (it tells the screens itself).
        if (e.type === "name" && e.channel.kind === "input") (this.rt.channels[key] ??= {}).name = e.name;
        return;
      }
      const st = (this.rt.channels[key] ??= {});
      if (e.type === "mute") st.muted = e.muted;
      else if (e.type === "name") st.name = e.name;
      else if (e.type === "fader") {
        st.fader = e.level;
        // Moved on the surface: a recalled level written before is not sent again over it.
        const m = this.show.mics.find((x) => e.channel.kind === "input" && x.channel === e.channel.number);
        if (m) this.recentLevels.delete(m.n);
      }
      else if (e.type === "colour") st.colour = e.colour;
    }
    this.dirty.runtime = true;
    this.queueFlush();
  }

  /**
   * The desk channels that matter here: the mics' and extras' inputs and what the effect presets send to and
   * watch (`all`), and the mics' inputs alone (`mics`, whose sends are the effects). Worked out again only
   * when the show changed; anything that starts using a channel asks the desk for it (askMics, askPreset).
   */
  private watched() {
    const c = this.watchedSet;
    if (c && c.show === this.show && c.at === this.show.updatedAt) return c;
    const mics = new Set(this.show.mics.map((m) => `input:${m.channel}`));
    const all = new Set(mics);
    for (const x of this.show.extras) all.add(`input:${x.channel}`);
    for (const p of this.show.presets) for (const ch of presetChannels(p)) all.add(chKey(ch));
    return (this.watchedSet = { show: this.show, at: this.show.updatedAt, all, mics });
  }

  /** Dry run: the app plays the desk, every mic starts muted and named after its channel. */
  private seedDry() {
    for (const m of this.show.mics) {
      const st = (this.rt.channels[`input:${m.channel}`] ??= {});
      st.muted ??= true;
      st.fader ??= 0x6b;
    }
    for (const x of this.show.extras) {
      const st = (this.rt.channels[`input:${x.channel}`] ??= {});
      st.muted ??= true;
      st.fader ??= 0x6b;
    }
  }

  // ---------------------------------------------------------------- outside world

  noteLiveStage(from: string, cmd: string, protocol?: number) {
    this.rt.livestage = { lastAt: Date.now(), from, protocol: protocol ?? this.rt.livestage.protocol, lastCommand: cmd };
    this.dirty.runtime = true;
    this.queueFlush();
  }

  setCloudStatus(status: Runtime["cloud"]["status"], error: string | null) {
    this.rt.cloud = { status, error, at: Date.now() };
    this.dirty.runtime = true;
    this.queueFlush();
  }

  /** A future meter source (e.g. a Dante feed) calls this with 0–1 per mic number. */
  setMeters(source: string | null, values: Record<string, number> | null) {
    this.rt.meterSource = source;
    this.rt.meters = values;
    this.dirty.runtime = true;
    this.queueFlush();
  }

  /** Runtime state kept outside the engine changed (the show network): tell the screens. */
  runtimeChanged() {
    this.dirty.runtime = true;
    this.queueFlush();
  }

  /** Whole-show replacement after an import merge. */
  replaceShow(next: SoundShow) {
    this.show = next;
    if (!sceneById(next, this.rt.selectedSceneId)) this.rt.selectedSceneId = visibleScenes(next)[0]?.id ?? null;
    if (!sceneById(next, this.rt.activeSceneId)) {
      this.rt.activeSceneId = null;
      this.rt.cue = -1;
    }
    if (this.desk.connected) this.askDesk();
    this.configureAudio();
    this.touch();
    this.dirty.runtime = true;
    this.queueFlush();
  }

  status() {
    const sc = this.activeScene();
    return {
      desk: { ...this.rt.desk, mode: this.settings.desk.mode, readOnly: this.desk.readOnly || undefined },
      activeScene: sc ? { id: sc.id, code: sc.code, name: sc.name } : null,
      cue: sc && this.rt.cue >= 0 ? { n: this.rt.cue + 1, label: sc.cues[this.rt.cue]?.label, next: sc.cues[this.rt.cue + 1]?.label ?? null } : null,
      selectedScene: this.rt.selectedSceneId,
      backstage: (() => {
        const nx = sceneById(this.show, nextSceneFor(this.show, this.rt));
        const chk = (x: SoundScene | null) => (x ? { id: x.id, code: x.code, name: x.name, check: sceneCheckState(this.show, x), by: x.checked?.by ?? null, at: x.checked?.at ?? null } : null);
        return { live: chk(sc), next: chk(nx), nextSetByOperator: this.rt.nextPinned };
      })(),
      mics: this.show.mics.map((m) => {
        const holder = sc ? castWithMics(this.show, sc).find((c) => c.mic === m.n)?.char : this.show.characters.find((c) => c.defaultMic === m.n);
        return { mic: m.n, input: m.channel, deskName: this.rt.channels[`input:${m.channel}`]?.name, who: holder?.name, live: micLive(this.show, this.rt, m.n), fx: this.rt.fx[m.n] ? presetById(this.show, this.rt.fx[m.n].preset)?.name : undefined, waiting: this.pending.has(m.n) || undefined, signal: this.rt.signal ? this.rt.signal[m.n] : undefined };
      }),
      livestage: this.rt.livestage,
      sync: { mode: this.settings.sync.mode, cloud: this.rt.cloud },
      audio: { status: this.rt.audio.status, source: this.rt.audio.source, device: this.rt.audio.device, error: this.rt.audio.error, noSignal: this.rt.signal ? Object.entries(this.rt.signal).filter(([, v]) => !v).map(([k]) => Number(k)) : null },
      manual: this.rt.manual,
      shader: this.settings.shader.enabled ? { state: this.rt.shader.state, error: this.rt.shader.error, recording: this.rt.shader.recording, take: this.rt.shader.take?.name ?? null, waiting: this.rt.shader.pending } : null,
      recording: this.rt.rec.state === "recording" ? { name: this.rt.rec.session?.name, writing: this.rt.rec.open.map((o) => o.name), warnings: this.rt.rec.warnings } : null,
      show: { name: this.show.name, scenes: this.show.scenes.length, characters: this.show.characters.length },
      levels: {
        recall: this.settings.recallLevels,
        saved: sc?.levels ? Object.fromEntries(Object.entries(sc.levels).map(([id, db]) => [charById(this.show, id)?.name ?? id, db])) : null,
        trims: Object.fromEntries(Object.entries(this.rt.trims).map(([id, db]) => [charById(this.show, id)?.name ?? id, db])),
        waiting: this.pendingLevels.size ? [...this.pendingLevels.keys()] : undefined,
      },
    };
  }

  backstage() {
    return backstageView(this.show, this.rt, this.settings.greenroom);
  }

  pendingMics(): Record<string, boolean> {
    return Object.fromEntries([...this.pending].map(([k, v]) => [String(k), !v]));
  }

  // ---------------------------------------------------------------- change fan-out

  /**
   * Signal per mic number from the Dante feed. When the feed follows the desk's mutes a muted mic is silent
   * whatever its pack does, so only live mics are judged (a muted one is left out: unknown, not "no signal").
   * Returns true when it changed.
   */
  private publishSignal(): boolean {
    let next: Record<string, boolean> | null = null;
    if (this.rawSignal) {
      next = {};
      for (const m of this.show.mics) {
        if (m.dante == null || !this.rawSignal.has(m.dante)) continue;
        if (this.settings.audio.feedFollowsMutes && micLive(this.show, this.rt, m.n) !== true) continue;
        next[m.n] = this.rawSignal.get(m.dante)!;
      }
    }
    if (JSON.stringify(next) === JSON.stringify(this.rt.signal)) return false;
    this.rt.signal = next;
    return true;
  }

  private queueFlush() {
    if (this.flushQueued) return;
    this.flushQueued = true;
    setImmediate(() => this.flush());
  }

  private flush() {
    this.flushQueued = false;
    const d = this.dirty;
    this.dirty = { show: false, settings: false, runtime: false };
    // Each step on its own: one that throws (a full disk, a bad recorder state) must not stop the screens,
    // LiveStage or the recorder from hearing about the change.
    const step = (what: string, f: () => void) => {
      try {
        f();
      } catch (e) {
        this.ev.log(`${what}: ${e instanceof Error ? e.stack ?? e.message : e}`);
      }
    };
    if (d.settings) step("could not save settings", () => saveSettings(this.settings));
    if (d.show) this.scheduleSave();
    if (d.runtime || d.show) this.saveLiveSoon();
    // A mute changed what counts as signal (the feed follows the mutes): the screens get it in this flush.
    if ((d.runtime || d.show) && this.rawSignal && this.publishSignal()) d.runtime = true;
    // Tell LiveStage (OSC replies) about every mic that changed, whatever changed it.
    step("telling LiveStage", () => {
      const sc = this.activeScene() ?? this.selectedScene();
      for (const m of this.show.mics) {
        const live = micLive(this.show, this.rt, m.n);
        if (this.lastMic.get(m.n) !== live) {
          const had = this.lastMic.has(m.n);
          this.lastMic.set(m.n, live);
          if (had && live !== undefined) {
            const holder = sc ? castWithMics(this.show, sc).find((c) => c.mic === m.n)?.char : undefined;
            this.ev.mic(m.n, holder?.name ?? this.show.characters.find((c) => c.defaultMic === m.n)?.name ?? `Mic ${m.n}`, live);
          }
        }
      }
      const cueKey = `${this.rt.activeSceneId}:${this.rt.cue}`;
      if (cueKey !== this.lastCue) {
        this.lastCue = cueKey;
        this.ev.cue(this.rt.activeSceneId ?? "", this.rt.cue + 1);
      }
    });
    if (this.settings.deskNames) step("naming desk channels", () => this.syncDeskNames());
    // The recorder follows what is now live (it may change rt.rec, which comes round in the next flush).
    if (d.runtime || d.show) {
      step("recorder", () => this.rec.sync());
      step("shader link", () => this.shader.sync());
    }
    if (d.show || d.settings || d.runtime) step("updating the screens", () => this.ev.change(d));
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 300);
  }

  saveNow() {
    try {
      saveShow(this.show);
    } catch (e) {
      this.ev.log(`could not save the show: ${e instanceof Error ? e.message : e}`);
    }
  }

  private liveTimer: ReturnType<typeof setTimeout> | null = null;
  private saveLiveSoon() {
    if (this.liveTimer) return;
    this.liveTimer = setTimeout(() => {
      this.liveTimer = null;
      try {
        // Most runtime changes (a mute, a level from the desk) change nothing that is kept: no write then.
        const keep = { activeSceneId: this.rt.activeSceneId, nextSceneId: this.rt.nextSceneId, nextPinned: this.rt.nextPinned, cue: this.rt.cue, fx: this.rt.fx, bases: this.bases, trims: this.rt.trims, manual: this.rt.manual.on };
        const json = JSON.stringify(keep);
        if (json === this.lastLiveJson) return;
        saveLive({ ...keep, savedAt: Date.now() });
        this.lastLiveJson = json;
      } catch {
        /* next change tries again */
      }
    }, 500);
  }

  /** Save, close the desk link; a recording is left to carry on after the restart (its files are finished). */
  async shutdown() {
    this.audio.stop();
    this.shader.stop();
    const leaving = this.rec.recording ? this.rec.stop("left") : Promise.resolve();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveNow();
    }
    try {
      saveLive({ activeSceneId: this.rt.activeSceneId, nextSceneId: this.rt.nextSceneId, nextPinned: this.rt.nextPinned, cue: this.rt.cue, fx: this.rt.fx, bases: this.bases, trims: this.rt.trims, manual: this.rt.manual.on, savedAt: Date.now() });
    } catch {
      /* best effort */
    }
    this.desk.close();
    if (this.fadeTimer) clearInterval(this.fadeTimer);
    await leaving;
  }
}

function parseChannel(k: string | undefined): DliveChannel | null {
  if (!k) return null;
  const [kind, num] = k.split(":");
  const v = Number(num);
  return kind && Number.isInteger(v) ? ({ kind, number: v } as DliveChannel) : null;
}

function joinKey() {
  const a = new Uint8Array(18);
  crypto.getRandomValues(a);
  return Buffer.from(a).toString("base64url");
}

/** A short fingerprint of a text (FNV-1a), so a pull applies exactly what its dry run showed. */
function hashText(t: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
}
