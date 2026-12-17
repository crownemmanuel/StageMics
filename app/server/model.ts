// StageMics: the data model shared by the service (Node) and the UI (browser).
// Pure: no Node or DOM APIs, only erasable TypeScript (Node loads it directly with type stripping).
//
// Two files on disk, both versioned and migrated on load:
//   show.json      the show: mics, characters, scenes with cast / mic assignments / cues, effect presets
//   settings.json  this computer: desk address, sync mode, cloud keys
// Runtime state (what is live, effects applied, what the desk reports) is not part of either.
// Recordings have their own files (session.json per recording, see app/server/recorder.ts).

import type { DliveChannel, DliveKind } from "../../shared/dlive.ts";

export const SHOW_VERSION = 1;
export const SETTINGS_VERSION = 1;
export const MIC_COUNT = 12;

export type Gender = "male" | "female";
export type FxAmount = "light" | "medium" | "full";
export const FX_AMOUNTS: FxAmount[] = ["light", "medium", "full"];
/** dB added to every send of a preset for each amount (the result is clamped to +10 dB). */
export const FX_AMOUNT_DB: Record<FxAmount, number> = { light: -10, medium: 0, full: 6 };

export interface Character {
  id: string;
  name: string;
  gender: Gender;
  /** Placeholder avatar colours (index into AVATAR_PALETTE). */
  palette: number;
  /** Uploaded photo, a file name in the data folder's photos/ (served at /photos/<file>). */
  photo: string | null;
  /** Tiny JPEG data URL (≤ 64 px) made by the operator screen at upload, mirrored to the cloud backstage page. */
  thumb: string | null;
  /** Mic this character wears unless a scene says otherwise. */
  defaultMic: number | null;
  /** Who plays the part ("Sister Miata"), from the mic chart or typed in. */
  actor?: string;
  /**
   * Non-speaking (a walk-on, a crowd member): never on a mic. In a scene they are in `walkOns`, not `cast`, so
   * cues, the desk, backstage mic checks, the mic chart and the recorder never see them; the green room TV does.
   */
  nonSpeaking?: true;
}

/** Mic n (1-based) is the desk input `channel`, and reaches this computer on Dante Virtual Soundcard channel `dante`. */
export interface MicDef {
  n: number;
  channel: number;
  /** 1-based channel of the Dante input device (meters, signal checks, the recorder); null: not on Dante. */
  dante: number | null;
}

/** A channel the recorder always records while it runs (a reference mix, audience mics), whatever the mutes say. */
export interface RecTrack {
  id: string;
  name: string;
  /** 1-based channel of the Dante input device. */
  dante: number;
}

export interface FxChoice {
  preset: string;
  amount: FxAmount;
}

export type CueTrigger = { kind: "manual" } | { kind: "livestage"; at: string };

export interface Cue {
  id: string;
  label: string;
  /** Cast members live in this cue; every other cast member is muted. */
  live: string[];
  /** Voice effect per character (character id → preset). A cast member not listed is dry. */
  fx: Record<string, FxChoice>;
  trigger: CueTrigger;
}

export interface SceneCheck {
  by: string;
  at: number;
  /** The mic list that was checked (micSig). A check counts only while the scene still matches it. */
  sig?: string;
}

export interface SoundScene {
  /** LiveStage's scene id for imported scenes (scene_…), so OSC from LiveStage matches up. */
  id: string;
  /** Display number from LiveStage ("7", "2.1"). */
  code: string;
  name: string;
  order: number;
  group: { id: string; name: string } | null;
  source: "livestage" | "local" | "demo";
  /** Set when a re-import no longer finds this scene in LiveStage; kept with its cues until removed. */
  removed: boolean;
  cast: string[];
  /** Non-speaking cast members in this scene (characters marked nonSpeaking): on the green room TV only, never on a mic. */
  walkOns?: string[];
  /** Per-scene mic for a character (set backstage or by the mic chart), overriding the character's default mic. 0 = no mic in this scene. */
  mics: Record<string, number>;
  /** When `mics` last changed (ms), so the cloud backstage can tell whose change is newer. */
  micsAt: number;
  cues: Cue[];
  /** Last backstage "All good" for this scene. */
  checked: SceneCheck | null;
  /**
   * Other LiveStage scene ids that mean this scene. A top-level import makes one scene per LiveStage group
   * (its id is the group's) and lists the group's scenes here, so OSC naming any of them finds it.
   */
  aliases?: string[];
  /**
   * Saved mic levels (Save levels in Show mode): fader dB per character (not per mic, so it follows them onto
   * another pack), −54 = off. Recalled when the scene goes live, plus the character's running trim.
   */
  levels?: Record<string, number>;
  /** When `levels` were saved (ms). */
  levelsAt?: number;
  /** The crew's note for this scene (the /backstageNote page and Build), e.g. "Collect Mary's pack after". */
  note?: string;
}

export type FxSendKind = "monoFxSend" | "stereoFxSend";
export interface FxSend {
  kind: FxSendKind;
  number: number;
  /** Send level at amount "medium". */
  db: number;
}
export type WatchKind = "fxReturn" | "dca";
export interface WatchChannel {
  kind: WatchKind;
  number: number;
}

export interface EffectPreset {
  id: string;
  name: string;
  desc: string;
  sends: FxSend[];
  /** FX returns / DCAs the effect needs open: Build mode warns when one is at −inf or muted. */
  watch: WatchChannel[];
  fadeIn: number;
  fadeOut: number;
}

export interface ShowSource {
  kind: "livestage";
  showName: string;
  via: string;
  importedAt: number;
}

export interface SoundShow {
  version: number;
  showId: string;
  name: string;
  mics: MicDef[];
  characters: Character[];
  scenes: SoundScene[];
  presets: EffectPreset[];
  /** Desk inputs that are not actors' mics but the operator needs all show long (Dante music players…). */
  extras: ExtraChannel[];
  /** Dante channels the recorder records the whole time (not gated by mutes). */
  recTracks: RecTrack[];
  source: ShowSource | null;
  updatedAt: number;
}

export interface ExtraChannel {
  id: string;
  /** What the operator sees ("Dante 1"); the desk's own name shows next to it. */
  name: string;
  /** Desk input 1–128. */
  channel: number;
}

export type DeskMode = "desk" | "dry";
export interface DeskSettings {
  host: string;
  port: number;
  /** Base MIDI channel as the desk shows it (1–12). */
  baseChannel: number;
  /** "dry": rehearse without a desk; nothing is sent, the screen acts as the desk. */
  mode: DeskMode;
}

export interface CloudSettings {
  /** Firebase web config (public values). */
  apiKey: string;
  projectId: string;
  databaseURL: string;
  /** "127.0.0.1" to use the local Firebase emulators (Auth 9099, Database 9000), or "host:dbPort:authPort". */
  emulatorHost: string;
  /** Where the static backstage page is hosted once deployed (e.g. https://my-show.web.app/backstage.html). */
  hostedUrl: string;
  /** Secret in the backstage URL; the database rules only open a show to someone who has it. */
  joinKey: string;
  /** Anonymous Firebase account of this Sound app (kept so it stays the owner of its show). */
  refreshToken: string;
  uid: string;
}

/** The green room TV (docs/APP.md, "Green room display"): what it shows and how. Set by the operator or the stage manager. */
export interface GreenroomSettings {
  /**
   * lower: a band along the bottom (now left, next right; a long cast scrolls) · lowerAll: the same band, a bit
   * taller, with everyone in both scenes sized to fit at once (no scrolling) · half: a panel down the right side ·
   * full: the whole screen.
   */
  layout: "lower" | "lowerAll" | "half" | "full";
  /** Behind the lower third and the side panel: the show's key green by default (#008000), so a video system can key it out. Full screen is always dark. */
  background: string;
  showNext: boolean;
  /** Who is in the next scene (off when the list is too long to be useful). */
  showNextCast: boolean;
  showMics: boolean;
  showPhotos: boolean;
  /** The actor's name big, the character small under it (a character with no actor yet keeps its own name). */
  showActors: boolean;
}
export const GREENROOM_LAYOUTS = ["lower", "lowerAll", "half", "full"] as const;
export const DEFAULT_GREENROOM: GreenroomSettings = { layout: "full", background: "#008000", showNext: true, showNextCast: true, showMics: true, showPhotos: true, showActors: false };

/** The mic chart (docs/APP.md, "Mic chart"): pushed to and pulled from the Firebase project of `sync.cloud`. */
export interface MicChartSettings {
  /** The hosted chart page; "" = https://<project>.web.app/micchart.html. */
  hostedUrl: string;
  /** How this computer shows up for the admin who approves it. */
  computerName: string;
  /** This computer's own anonymous Firebase account (an admin approves it once on the chart page). */
  refreshToken: string;
  uid: string;
  /** Last push / pull from this computer (local time) and the show it was for. */
  pushed: { showId: string; at: number } | null;
  pulled: { showId: string; at: number } | null;
}

export interface Settings {
  version: number;
  desk: DeskSettings;
  sync: {
    mode: "local" | "cloud";
    /** LAN address the QR code points at; null picks the first private address. */
    lanIp: string | null;
    cloud: CloudSettings;
  };
  /** The operator screen and its API answer other computers too (off: only this computer). */
  allowRemoteOperator: boolean;
  /** Network control: OSC commands (LiveStage, a lighting console, Companion…) on this UDP port. */
  network: { oscEnabled: boolean; oscPort: number };
  audio: AudioSettings;
  recorder: RecorderSettings;
  /** Scene markers to Shader's video recorder (docs/APP.md, "Shader video recorder"). */
  shader: ShaderSettings;
  /** Set the cast's faders to their saved levels (plus tonight's trims) when a scene goes live. */
  recallLevels: boolean;
  /**
   * Name the desk's mic channels after who wears them in the live scene (the dLive shows 8 characters). The
   * desk's own names are saved first (desk-names.json) and put back with desk.restoreNames.
   */
  deskNames: boolean;
  micchart: MicChartSettings;
  greenroom: GreenroomSettings;
  /**
   * Cast photos from a phone (/photos): anyone on the network with the key (in the QR code) may set a
   * character's photo, nothing else. Off: the page and its upload are refused.
   */
  photos: { enabled: boolean; key: string };
}

export interface ShaderSettings {
  enabled: boolean;
  /** The computer running Shader (127.0.0.1 = this one) and its recorder port. */
  host: string;
  port: number;
  /** The pairing key Shader shows: sent as a Bearer token, never logged, never sent to the screens. */
  key: string;
  /** The Shader paired over the show network (its StageNet id): its new address is followed when it moves. '' = typed by hand. */
  peerId: string;
  /** What Shader allowed when it approved the pairing ("markers", "record"); null = not known (a pasted key, or Shader asked). */
  can: string[] | null;
}

/** "device": an audio input of this computer (the Dante Virtual Soundcard); "test": a built-in test signal. */
export type AudioSourceKind = "off" | "device" | "test";
export interface AudioSettings {
  source: AudioSourceKind;
  /** Input device name as this computer shows it, e.g. "Dante Virtual Soundcard". */
  device: string;
  /** Sample rate to ask for; 0 = whatever the device runs at (never changes the Dante clock). */
  rate: number;
  /** A mic whose level stays below this (dBFS) for 2 s has "no signal": pack off, dead battery, out of range. */
  noSignalDb: number;
  /**
   * The Dante feed is muted with the channel (e.g. Direct Outs that follow the mute): a muted mic is silent
   * whatever its pack does, so signal is only judged on live mics. Off when Dante comes before the mute (tie lines).
   */
  feedFollowsMutes: boolean;
}
export interface RecorderSettings {
  /** Where recordings go; "" = "StageMics Recordings" in the home folder. */
  folder: string;
  /** Kept from before an unmute and after a mute, so the first and last syllable survive (ms). */
  preRollMs: number;
  postRollMs: number;
}

// ---------------------------------------------------------------- runtime (not saved in the show)

export interface DeskChannelState {
  name?: string;
  muted?: boolean;
  /** Fader level byte (0 = −inf, 0x6B = 0 dB). */
  fader?: number;
  colour?: string;
}

export type DeskStatus = "dry" | "connecting" | "connected" | "offline";

export interface Runtime {
  selectedSceneId: string | null;
  activeSceneId: string | null;
  /** The scene backstage should check next. Follows the running order unless the operator set it. */
  nextSceneId: string | null;
  /** True when the operator chose the next scene (it then stays until that scene goes live). */
  nextPinned: boolean;
  /** 0-based cue index in the active scene, −1 when none. */
  cue: number;
  /** Effect applied per mic number. */
  fx: Record<string, FxChoice>;
  desk: { status: DeskStatus; host: string; port: number; error: string | null; since: number; queried: boolean };
  /** What the desk reports per channel, keyed by chKey(). In dry mode the app plays the desk. */
  channels: Record<string, DeskChannelState>;
  /** Send levels the desk reports, keyed by sendKey(). */
  sends: Record<string, number>;
  livestage: { lastAt: number | null; from: string | null; protocol: number | null; lastCommand: string | null };
  /** Manual takeover: show commands from outside the operator screen (OSC, API, agents) are ignored, counted and logged. */
  manual: { on: boolean; since: number | null; ignored: number; last: { cmd: string; from: string; at: number } | null };
  /** The OSC listener as it is now. */
  osc: { status: "off" | "listening" | "error"; port: number; error: string | null };
  cloud: { status: "off" | "connecting" | "live" | "error"; error: string | null; at: number | null };
  /** Signal meters per mic (0–1, −60…0 dBFS). Null until a meter source (the Dante feed) runs. Not broadcast with the rest: screens get them ~10 times a second as `meters` messages. */
  meters: Record<string, number> | null;
  meterSource: string | null;
  /** Desk channel names saved before StageMics renamed them after the cast (see Settings.deskNames). */
  deskNames: { saved: number; host: string | null };
  lan: { address: string; name: string }[];
  appVersion: string;
  /** The Dante (or test) audio input. */
  audio: AudioStatus;
  /** Per mic number: true = signal, false = below the no-signal level for 2 s. Null while no audio comes in. */
  signal: Record<string, boolean> | null;
  rec: RecStatus;
  shader: ShaderStatus;
  /**
   * Tonight's running trim per character (dB): how far the operator moved them from their saved level in the
   * last scene they had one, carried into the next scenes' recalled levels. Kept in live.json for the day.
   */
  trims: Record<string, number>;
  /** The show network (StageNet): who is out there, questions from other StageMics, show transfers. Set by main.ts. */
  network?: import("./peers.ts").NetworkRuntime;
}

/** One marker event as the screens see it. */
export interface ShaderEventInfo {
  id: string;
  type: "scene.enter" | "scene.exit" | "marker";
  label: string;
  at: number;
  /** waiting: in the outbox; skipped: Shader was not recording; rejected: Shader refused it (error says why). */
  state: "waiting" | "saved" | "duplicate" | "skipped" | "rejected";
  error?: string;
}

/** The link to Shader's video recorder. */
export interface ShaderStatus {
  state: "off" | "connecting" | "connected" | "error";
  target: string;
  error: string | null;
  app: string | null;
  version: string | null;
  /** Shader's take, as of its last answer. */
  recording: boolean | null;
  take: { id: string; name: string | null; startedUtc: number | null } | null;
  /** Events waiting to be saved by Shader. */
  pending: number;
  /** Round trip and the two clocks' difference (Shader − this computer) from the best probe. */
  clock: { rttMs: number; uncertaintyMs: number; skewMs: number | null; at: number } | null;
  lastContact: number | null;
  recent: ShaderEventInfo[];
  /** Shader allowed this StageMics to start recordings (true), did not (false), or it is not known (null). */
  canRecord: boolean | null;
  /** A scene went live while Shader was not recording: offer to start (the operator screen asks). */
  offerStart: { sceneId: string; code: string; name: string; at: number } | null;
}

export interface AudioStatus {
  status: "off" | "starting" | "running" | "error";
  source: AudioSourceKind;
  device: string | null;
  rate: number | null;
  /** Dante channels being read. */
  channels: number[];
  error: string | null;
  since: number;
  /** Times audio was lost (the computer was too slow to read it, or the device restarted). */
  gaps: number;
  /** Every channel is pure digital silence: Dante Virtual Soundcard stopped, or no microphone permission. */
  silent: boolean;
}

export interface RecExport {
  id: string;
  session: string;
  label: string;
  state: "running" | "done" | "error";
  /** 0–1 */
  progress: number;
  folder: string;
  /** `folder` inside the recording's folder ("Export/Full show"), for rec.reveal. */
  sub: string;
  files: number;
  error: string | null;
  at: number;
}

/** The recorder as the screens see it. Positions are in samples of the recording's timeline. */
export interface RecStatus {
  state: "idle" | "recording";
  /** The recording being made, else the last one. */
  session: { id: string; name: string; folder: string; startedAt: number; rate: number } | null;
  /** Who is being written right now. */
  open: { key: string; track: string; name: string; mic: number | null; since: number }[];
  /** Bumped whenever segments, scenes or markers change: the Recorder tab then fetches rec.session. */
  rev: number;
  segments: number;
  error: string | null;
  warnings: string[];
  /** The recording carried on after the app restarted (or the audio came back). */
  resumed: { at: number; lostSeconds: number } | null;
  disk: { free: number; total: number } | null;
  exports: RecExport[];
  folder: string;
}

/** ~10 times a second to operator screens: levels and the recorder's pulse. */
export interface MeterFrame {
  at: number;
  /** Per mic number, 0–1 (−60…0 dBFS peak). */
  mics: Record<string, number>;
  /** Per always-recorded track id. */
  tracks: Record<string, number>;
  /** `writeAgo`: ms since the last write reached the disk (measured on the service, so any screen's clock is fine). */
  rec: { pos: number; rate: number; bytes: number; writeAgo: number | null } | null;
}

// ---------------------------------------------------------------- recordings (session.json)

export interface RecTrackInfo {
  id: string;
  kind: "character" | "mic" | "always";
  name: string;
  charId?: string;
  mic?: number;
}
/** One stretch of one mic, written while it was live (one mono 24-bit WAV in segments/). */
export interface RecSegment {
  id: number;
  file: string;
  /** RecTrackInfo id: "char:<id>", "mic:<n>" (nobody in the scene had it) or "rec:<id>" (always recorded). */
  track: string;
  mic: number | null;
  dante: number;
  /** First sample on the recording's timeline. */
  start: number;
  length: number;
  open: boolean;
  scene: string | null;
  /** Closed after a crash from what was on disk. */
  recovered?: boolean;
}
export interface RecSceneRun {
  scene: string;
  code: string;
  name: string;
  start: number;
  end: number | null;
}
export interface RecMarker {
  at: number;
  kind: "cue" | "mark" | "gap";
  label: string;
}
export interface RecSession {
  version: number;
  id: string;
  name: string;
  showId: string;
  showName: string;
  startedAt: number;
  stoppedAt: number | null;
  updatedAt: number;
  /** "interrupted": the app stopped while recording (crash, quit); its files were closed from what was on disk. */
  state: "recording" | "stopped" | "interrupted";
  /** 0 until the first audio arrives. */
  rate: number;
  /** Timeline length in samples. */
  length: number;
  /** Each time audio (re)started: where on the timeline. */
  runs: { offset: number; at: number; source: string }[];
  tracks: Record<string, RecTrackInfo>;
  segments: RecSegment[];
  scenes: RecSceneRun[];
  markers: RecMarker[];
  nextSegment: number;
  preRollMs: number;
  postRollMs: number;
}

/** What the backstage page gets: no settings, no desk internals. */
export interface BackstageView {
  showName: string;
  /** Per mic number: is the pack sending (from the Dante feed)? Null when the sound desk has no audio feed. */
  signal: Record<string, boolean> | null;
  /** `mics`: every cast member's mic in that scene (defaults filled in). */
  scenes: { id: string; code: string; name: string; cast: string[]; mics: Record<string, number>; micsAt: number; checked: SceneCheck | null }[];
  characters: { id: string; name: string; gender: Gender; palette: number; photo: string | null; thumb: string | null; defaultMic: number | null; actor?: string; nonSpeaking?: true }[];
  micCount: number;
  activeSceneId: string | null;
  nextSceneId: string | null;
  /** For the green room TV: the scene on stage and the one after it in the running order (any scene, cast or not), and how to show them. Only from StageMics itself (not the cloud mirror). */
  greenroom?: GreenroomSettings & { now: GreenroomScene | null; next: GreenroomScene | null };
  /** Every scene in running order (cast or not) with the crew's note, for the backstage notes page. */
  lineup?: { id: string; code: string; name: string; note: string }[];
}
export interface GreenroomScene {
  id: string;
  code: string;
  name: string;
  /** Cast in order, with the mic each wears there (null = none); non-speaking cast last, `silent`, never with a mic. */
  cast: { id: string; mic: number | null; silent?: true }[];
}

// ---------------------------------------------------------------- helpers

/** Longest scene note kept (characters). */
export const NOTE_MAX = 4000;

export const chKey = (c: DliveChannel) => `${c.kind}:${c.number}`;
export const sendKey = (from: DliveChannel, to: DliveChannel) => `${chKey(from)}>${chKey(to)}`;
export const micInput = (show: SoundShow, n: number): DliveChannel | null => {
  const m = show.mics.find((x) => x.n === n);
  return m ? { kind: "input", number: m.channel } : null;
};
/** A saved level: fader dB from −54 (off) to +10, to 0.1 dB. */
export const clampLevelDb = (db: number) => (Number.isFinite(db) ? Math.round(Math.max(-54, Math.min(10, db)) * 10) / 10 : -54);
/** Trims: at most this far either way, and anything up to one fader step (about half a dB) is no trim. */
export const TRIM_MAX_DB = 12;
export const TRIM_MIN_DB = 0.6;

export const isKind = (k: string, list: DliveKind[]) => list.includes(k as DliveKind);

/** "127.0.0.1" (the standard ports) or "host:dbPort:authPort" for the Firebase emulators. */
export function emulatorPorts(h: string): { host: string; db: number; auth: number } {
  const [host, db, auth] = h.trim().split(":");
  const port = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) && +v > 0 && +v < 65536 ? +v : d);
  return { host: host || "127.0.0.1", db: port(db, 9000), auth: port(auth, 9099) };
}

export function uid(prefix: string) {
  return `${prefix}_${Date.now().toString(36).slice(-5)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Placeholder avatar colours: background, robe, hair (from the approved mock-up). */
export const AVATAR_PALETTE: { bg: string; robe: string; hair: string }[] = [
  { bg: "#2F4C8F", robe: "#7FA2E8", hair: "#2A1C14" },
  { bg: "#6B4A2E", robe: "#C89B6A", hair: "#2A1C14" },
  { bg: "#5B4B9A", robe: "#EDE7DA", hair: "#3A2A1E" },
  { bg: "#8F3B4C", robe: "#E39AA8", hair: "#1E140E" },
  { bg: "#3E6B5A", robe: "#9CC9B6", hair: "#4A3628" },
  { bg: "#7A5A1F", robe: "#E6C27A", hair: "#2A1C14" },
  { bg: "#5E6B2F", robe: "#C7D08C", hair: "#33241A" },
  { bg: "#2F6F7A", robe: "#8FD0DA", hair: "#5A5048" },
  { bg: "#7A3F8F", robe: "#D3A2E6", hair: "#2A1C14" },
  { bg: "#3F5F8F", robe: "#A9C1E8", hair: "#8A8580" },
  { bg: "#8F5A2F", robe: "#E8B98A", hair: "#6B6560" },
  { bg: "#2F7A5A", robe: "#8FD9B6", hair: "#2A1C14" },
];

export function defaultMics(): MicDef[] {
  return Array.from({ length: MIC_COUNT }, (_, i) => ({ n: i + 1, channel: 77 + i, dante: i + 1 }));
}

export function defaultPresets(): EffectPreset[] {
  return [
    {
      id: "fx_heaven",
      name: "Heaven",
      desc: "Delay + hall",
      sends: [
        { kind: "monoFxSend", number: 3, db: 0 },
        { kind: "monoFxSend", number: 2, db: -5 },
      ],
      watch: [
        { kind: "fxReturn", number: 3 },
        { kind: "fxReturn", number: 2 },
        { kind: "dca", number: 10 },
      ],
      fadeIn: 2,
      fadeOut: 2,
    },
    { id: "fx_echo", name: "Echo", desc: "Delay", sends: [{ kind: "monoFxSend", number: 3, db: 0 }], watch: [{ kind: "fxReturn", number: 3 }, { kind: "dca", number: 10 }], fadeIn: 1, fadeOut: 1.5 },
    { id: "fx_hall", name: "Big Hall", desc: "Reverb", sends: [{ kind: "monoFxSend", number: 2, db: 0 }], watch: [{ kind: "fxReturn", number: 2 }, { kind: "dca", number: 10 }], fadeIn: 1, fadeOut: 2 },
  ];
}

export function defaultSettings(): Settings {
  return {
    version: SETTINGS_VERSION,
    // Dry run until the operator switches to the desk: a fresh install never touches a live console by surprise.
    desk: { host: "192.168.1.70", port: 51325, baseChannel: 12, mode: "dry" },
    sync: {
      mode: "local",
      lanIp: null,
      cloud: { apiKey: "", projectId: "", databaseURL: "", emulatorHost: "", hostedUrl: "", joinKey: "", refreshToken: "", uid: "" },
    },
    allowRemoteOperator: false,
    network: { oscEnabled: true, oscPort: 1451 },
    audio: { source: "off", device: "", rate: 0, noSignalDb: -70, feedFollowsMutes: true },
    recorder: { folder: "", preRollMs: 100, postRollMs: 250 },
    shader: { enabled: false, host: "127.0.0.1", port: 9202, key: "", peerId: "", can: null },
    recallLevels: true,
    deskNames: false,
    micchart: { hostedUrl: "", computerName: "", refreshToken: "", uid: "", pushed: null, pulled: null },
    greenroom: { ...DEFAULT_GREENROOM },
    // The key is made on first start (Engine), so every install has its own.
    photos: { enabled: true, key: "" },
  };
}

/** A demo show (the approved mock-up's cast), so a first start is not empty. Import from LiveStage replaces it. */
export function demoShow(): SoundShow {
  const names: [string, string, Gender][] = [
    ["mary", "Mary", "female"], ["joseph", "Joseph", "male"], ["gabriel", "Gabriel", "male"], ["martha", "Martha", "female"],
    ["innkeeper", "Innkeeper", "male"], ["narrator", "Narrator", "female"], ["amos", "Amos", "male"], ["elizabeth", "Elizabeth", "female"],
    ["rachel", "Rachel", "female"], ["simeon", "Simeon", "male"], ["anna", "Anna", "female"], ["levi", "Levi", "male"],
  ];
  const characters: Character[] = names.map(([id, name, gender], i) => ({ id: `ch_${id}`, name, gender, palette: i, photo: null, thumb: null, defaultMic: i + 1 }));
  const c = (id: string) => `ch_${id}`;
  const crowd = ["joseph", "mary", "innkeeper", "martha", "rachel", "simeon", "anna", "levi", "amos", "elizabeth"];
  let qn = 0;
  const q = (label: string, live: string[], extra: { fx?: Record<string, string>; at?: string } = {}): Cue => ({
    id: `cue_demo${++qn}`,
    label,
    live: live.map(c),
    fx: Object.fromEntries(Object.entries(extra.fx ?? {}).map(([k, v]) => [c(k), { preset: v, amount: "medium" as FxAmount }])),
    trigger: extra.at ? { kind: "livestage", at: extra.at } : { kind: "manual" },
  });
  const raw: [string, string, string[], Cue[]][] = [
    ["1.1", "The Book", ["narrator"], [q("Narration", ["narrator"])]],
    ["2.1", "Joseph is back!", ["joseph", "innkeeper", "martha"], [q("Intro", ["joseph", "innkeeper"]), q("Song vocal", ["innkeeper"], { at: "0:42" }), q("Speaks", ["joseph", "innkeeper", "martha"], { at: "2:15" })]],
    ["4", "Mary's House", ["mary", "martha", "elizabeth"], [q("Evening", ["mary", "martha", "elizabeth"])]],
    ["7", "Gabriel at the Well", ["mary", "gabriel", "martha"], [
      q("At the well", ["mary", "martha"]),
      q("Gabriel appears", ["mary", "gabriel"], { fx: { gabriel: "fx_heaven" } }),
      q("Do not be afraid", ["gabriel"], { fx: { gabriel: "fx_heaven" }, at: "1:12" }),
      q("Martha returns", ["mary", "martha"]),
    ]],
    ["12", "Son of David", ["joseph", "gabriel"], [q("Asleep", []), q("The dream", ["gabriel"], { fx: { gabriel: "fx_heaven" } }), q("He wakes", ["joseph"])]],
    ["15.2", "The Road Back", ["joseph", "mary", "levi", "anna"], [
      q("Leaving", ["joseph", "mary"]), q("Levi on the road", ["joseph", "levi"]), q("Rest", ["mary"]), q("The well", ["joseph", "mary", "anna"]),
      q("Anna's blessing", ["anna"], { fx: { anna: "fx_hall" } }), q("Mary sings", [], { at: "3:05" }), q("Rain", ["joseph", "mary"], { at: "4:20" }),
      q("Joseph prays", ["joseph"], { fx: { joseph: "fx_echo" } }), q("Night", ["joseph", "mary"]), q("Wolves", []), q("Levi returns", ["joseph", "levi"]),
      q("The hill", ["joseph", "mary", "levi"]), q("First sight", ["mary"]), q("Bethlehem!", ["joseph", "mary", "levi", "anna"]),
    ]],
    ["16", "No Room in the House of David", crowd, [
      q("The street", ["innkeeper", "rachel", "simeon", "levi", "anna"]), q("Joseph knocks", ["joseph", "innkeeper"]),
      q("The crowd argues", ["innkeeper", "rachel", "simeon", "levi", "anna", "amos", "martha", "elizabeth"]), q("Mary", ["mary", "joseph"]),
      q("The stable", ["innkeeper", "mary", "joseph"]), q("Everyone", crowd),
    ]],
    ["17", "The Manger", ["mary", "joseph"], [q("Birth", ["mary", "joseph"])]],
    ["18", "Heaven Can't Keep Quiet", ["amos", "gabriel", "narrator"], [q("The fields", ["amos", "narrator"]), q("The angel", ["amos", "gabriel"], { fx: { gabriel: "fx_heaven" } })]],
  ];
  const scenes: SoundScene[] = raw.map(([code, name, cast, cues], i) => ({
    id: `demo_${code.replace(".", "_")}`, code, name, order: i + 1, group: null, source: "demo", removed: false, cast: cast.map(c), mics: {}, micsAt: 0, cues, checked: null,
  }));
  return { version: SHOW_VERSION, showId: uid("sshow"), name: "Demo show", mics: defaultMics(), characters, scenes, presets: defaultPresets(), extras: [], recTracks: [], source: null, updatedAt: Date.now() };
}

// ---------------------------------------------------------------- migrations

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** Older or hand-edited show files → the current shape. Unknown fields are dropped; missing ones get defaults. */
export function migrateShow(raw: unknown): SoundShow {
  const r = obj(raw);
  const v = num(r.version, 1);
  if (v > SHOW_VERSION) throw new Error(`This show file is from a newer StageMics (format ${v}); update the app`);
  // Version 1 is the first format. Future migrations go here: if (v < 2) { …; }
  // `dante` came later: a file without it gets mic n on Dante channel n.
  const dante = (v: unknown, n: number) => (v === null ? null : typeof v === "number" && v >= 1 && v <= 512 ? Math.round(v) : n);
  const mics = arr(r.mics).map((m) => ({ n: num(obj(m).n, 0), channel: num(obj(m).channel, 0), dante: dante(obj(m).dante, num(obj(m).n, 0)) })).filter((m) => m.n >= 1 && m.channel >= 1 && m.channel <= 128);
  const byN = new Map(mics.map((m) => [m.n, m]));
  const fullMics = defaultMics().map((d) => byN.get(d.n) ?? d);
  // Mics added after the first 12 (Settings → Desk & mics → Add mic), as long as the numbers carry on without a hole.
  for (let k = MIC_COUNT + 1; byN.has(k) && k <= 32; k++) fullMics.push(byN.get(k)!);
  const characters: Character[] = arr(r.characters).map((x, i) => {
    const c = obj(x);
    return {
      id: str(c.id) || uid("ch"),
      name: str(c.name, "Unnamed"),
      gender: c.gender === "female" ? "female" : "male",
      palette: num(c.palette, i) % AVATAR_PALETTE.length,
      photo: typeof c.photo === "string" && c.photo ? c.photo : null,
      thumb: typeof c.thumb === "string" && c.thumb.startsWith("data:image/") ? c.thumb : null,
      defaultMic: typeof c.defaultMic === "number" ? c.defaultMic : null,
      ...(typeof c.actor === "string" && c.actor.trim() ? { actor: c.actor.trim().slice(0, 80) } : {}),
      ...(c.nonSpeaking === true ? { nonSpeaking: true as const } : {}),
    };
  });
  const amount = (a: unknown): FxAmount => (a === "light" || a === "full" ? a : "medium");
  const scenes: SoundScene[] = arr(r.scenes).map((x, i) => {
    const s = obj(x);
    const g = obj(s.group);
    return {
      id: str(s.id) || uid("scene"),
      code: str(s.code, String(i + 1)),
      name: str(s.name, "Scene"),
      order: num(s.order, i + 1),
      group: str(g.id) ? { id: str(g.id), name: str(g.name) } : null,
      source: s.source === "livestage" || s.source === "demo" ? s.source : "local",
      removed: s.removed === true,
      ...(arr(s.aliases).some((a) => typeof a === "string") ? { aliases: arr(s.aliases).filter((a): a is string => typeof a === "string" && !!a) } : {}),
      cast: arr(s.cast).filter((id): id is string => typeof id === "string"),
      ...(() => {
        const w = arr(s.walkOns).filter((id): id is string => typeof id === "string" && !!id && !arr(s.cast).includes(id));
        return w.length ? { walkOns: [...new Set(w)] } : {};
      })(),
      mics: Object.fromEntries(Object.entries(obj(s.mics)).filter((e): e is [string, number] => typeof e[1] === "number")),
      micsAt: num(s.micsAt, 0),
      cues: arr(s.cues).map((y) => {
        const q = obj(y);
        const t = obj(q.trigger);
        return {
          id: str(q.id) || uid("cue"),
          label: str(q.label, "Cue"),
          live: arr(q.live).filter((id): id is string => typeof id === "string"),
          fx: Object.fromEntries(
            Object.entries(obj(q.fx))
              .map(([k, f]): [string, FxChoice] => [k, { preset: str(obj(f).preset), amount: amount(obj(f).amount) }])
              .filter((e) => e[1].preset),
          ),
          trigger: t.kind === "livestage" ? { kind: "livestage", at: str(t.at) } : { kind: "manual" },
        } satisfies Cue;
      }),
      checked: typeof obj(s.checked).at === "number" ? { by: str(obj(s.checked).by), at: num(obj(s.checked).at, 0), ...(typeof obj(s.checked).sig === "string" ? { sig: str(obj(s.checked).sig) } : {}) } : null,
      ...(str(s.note).trim() ? { note: str(s.note).slice(0, NOTE_MAX) } : {}),
      ...(() => {
        const lv = Object.entries(obj(s.levels)).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]));
        return lv.length ? { levels: Object.fromEntries(lv.map(([k, v]) => [k, clampLevelDb(v)])), levelsAt: num(s.levelsAt, 0) } : {};
      })(),
    };
  });
  const presets: EffectPreset[] = arr(r.presets).map((x) => {
    const p = obj(x);
    return {
      id: str(p.id) || uid("fx"),
      name: str(p.name, "Effect"),
      desc: str(p.desc),
      sends: arr(p.sends).map((y) => {
        const s = obj(y);
        return { kind: s.kind === "stereoFxSend" ? "stereoFxSend" : "monoFxSend", number: Math.max(1, Math.min(16, num(s.number, 1))), db: Math.max(-54, Math.min(10, num(s.db, 0))) } satisfies FxSend;
      }),
      watch: arr(p.watch).map((y) => {
        const w = obj(y);
        return { kind: w.kind === "dca" ? "dca" : "fxReturn", number: num(w.number, 1) } satisfies WatchChannel;
      }),
      fadeIn: Math.max(0, num(p.fadeIn, 1)),
      fadeOut: Math.max(0, num(p.fadeOut, 1)),
    };
  });
  const src = obj(r.source);
  return {
    version: SHOW_VERSION,
    showId: str(r.showId) || uid("sshow"),
    name: str(r.name, "Show"),
    mics: fullMics,
    characters,
    scenes,
    presets,
    extras: arr(r.extras)
      .map((x) => ({ id: str(obj(x).id) || uid("ex"), name: str(obj(x).name).slice(0, 30), channel: num(obj(x).channel, 0) }))
      .filter((x) => x.name && x.channel >= 1 && x.channel <= 128),
    recTracks: arr(r.recTracks)
      .map((x) => ({ id: str(obj(x).id) || uid("rt"), name: str(obj(x).name).slice(0, 30), dante: Math.round(num(obj(x).dante, 0)) }))
      .filter((x) => x.name && x.dante >= 1 && x.dante <= 512),
    source: src.kind === "livestage" ? { kind: "livestage", showName: str(src.showName), via: str(src.via), importedAt: num(src.importedAt, 0) } : null,
    updatedAt: num(r.updatedAt, Date.now()),
  };
}

export function migrateSettings(raw: unknown): Settings {
  const d = defaultSettings();
  const r = obj(raw);
  const v = num(r.version, 1);
  if (v > SETTINGS_VERSION) throw new Error(`settings.json is from a newer StageMics (format ${v})`);
  const desk = obj(r.desk);
  const sync = obj(r.sync);
  const audio = obj(r.audio);
  const rec = obj(r.recorder);
  const ms = (v: unknown, dflt: number) => Math.max(0, Math.min(2000, Math.round(num(v, dflt))));
  const cloud = obj(sync.cloud);
  return {
    version: SETTINGS_VERSION,
    desk: {
      host: str(desk.host, d.desk.host).trim() || d.desk.host,
      port: (() => {
        const p = Math.round(num(desk.port, d.desk.port));
        return p >= 1 && p <= 65535 ? p : d.desk.port;
      })(),
      baseChannel: Math.max(1, Math.min(12, Math.round(num(desk.baseChannel, d.desk.baseChannel)))),
      mode: desk.mode === "desk" ? "desk" : "dry",
    },
    sync: {
      mode: sync.mode === "cloud" ? "cloud" : "local",
      lanIp: typeof sync.lanIp === "string" && sync.lanIp ? sync.lanIp : null,
      cloud: {
        apiKey: str(cloud.apiKey),
        projectId: str(cloud.projectId),
        databaseURL: str(cloud.databaseURL),
        emulatorHost: str(cloud.emulatorHost),
        hostedUrl: str(cloud.hostedUrl),
        joinKey: str(cloud.joinKey),
        refreshToken: str(cloud.refreshToken),
        uid: str(cloud.uid),
      },
    },
    allowRemoteOperator: r.allowRemoteOperator === true,
    network: {
      oscEnabled: obj(r.network).oscEnabled !== false,
      oscPort: (() => {
        const p = Math.round(num(obj(r.network).oscPort, d.network.oscPort));
        return p >= 1024 && p <= 65535 ? p : d.network.oscPort;
      })(),
    },
    audio: {
      source: audio.source === "device" || audio.source === "test" ? audio.source : "off",
      device: str(audio.device).slice(0, 200),
      rate: [44100, 48000, 88200, 96000].includes(num(audio.rate, 0)) ? num(audio.rate, 0) : 0,
      noSignalDb: Math.max(-96, Math.min(-20, num(audio.noSignalDb, d.audio.noSignalDb))),
      feedFollowsMutes: audio.feedFollowsMutes !== false,
    },
    recorder: { folder: str(rec.folder).slice(0, 1000), preRollMs: ms(rec.preRollMs, d.recorder.preRollMs), postRollMs: ms(rec.postRollMs, d.recorder.postRollMs) },
    shader: {
      enabled: obj(r.shader).enabled === true,
      host: str(obj(r.shader).host, d.shader.host).trim().slice(0, 200) || d.shader.host,
      port: (() => {
        const p = Math.round(num(obj(r.shader).port, d.shader.port));
        return p >= 1 && p <= 65535 ? p : d.shader.port;
      })(),
      key: str(obj(r.shader).key).trim().slice(0, 500),
      peerId: str(obj(r.shader).peerId).slice(0, 64),
      can: Array.isArray(obj(r.shader).can) ? (obj(r.shader).can as unknown[]).filter((c): c is string => typeof c === "string").slice(0, 8) : null,
    },
    recallLevels: r.recallLevels !== false,
    deskNames: r.deskNames === true,
    micchart: (() => {
      const m = obj(r.micchart);
      const stamp = (v: unknown) => {
        const o = obj(v);
        return typeof o.showId === "string" && o.showId && typeof o.at === "number" ? { showId: o.showId, at: o.at } : null;
      };
      return { hostedUrl: str(m.hostedUrl).trim().slice(0, 500), computerName: str(m.computerName).trim().slice(0, 60), refreshToken: str(m.refreshToken), uid: str(m.uid), pushed: stamp(m.pushed), pulled: stamp(m.pulled) };
    })(),
    greenroom: readGreenroom(r.greenroom),
    photos: { enabled: obj(r.photos).enabled !== false, key: str(obj(r.photos).key).trim().slice(0, 200) },
  };
}

/** Green room settings from a settings file or a command: anything missing or odd falls back to the default. */
export function readGreenroom(v: unknown, base: GreenroomSettings = DEFAULT_GREENROOM): GreenroomSettings {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const flag = (k: keyof GreenroomSettings) => (typeof o[k] === "boolean" ? (o[k] as boolean) : (base[k] as boolean));
  const bg = typeof o.background === "string" && /^#[0-9a-fA-F]{6}$/.test(o.background.trim()) ? o.background.trim().toUpperCase() : base.background;
  return {
    layout: (GREENROOM_LAYOUTS as readonly string[]).includes(o.layout as string) ? (o.layout as GreenroomSettings["layout"]) : base.layout,
    background: bg,
    showNext: flag("showNext"),
    showNextCast: flag("showNextCast"),
    showMics: flag("showMics"),
    showPhotos: flag("showPhotos"),
    showActors: flag("showActors"),
  };
}
