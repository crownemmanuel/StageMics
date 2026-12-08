#!/usr/bin/env node
// StageMics service: owns the dLive connection and runs the radio mics scene by scene.
//
//   node app/server/main.ts [--open] [--data <dir>] [--dist <dir>] [--http-port 1450] [--osc-port 1451] [--desk-readonly]
//
// Env equivalents: SOUND_DATA_DIR, SOUND_DIST_DIR (built screens), SOUND_HTTP_PORT, SOUND_OSC_PORT,
// SOUND_DESK_READONLY=1 (only questions ever go to the desk), SOUND_APP_VERSION.
// Once HTTP and OSC are listening it prints one line for an embedding shell:
//   SOUND_READY {"url":"http://localhost:1450","http":1450,"osc":1451,"data":"…","pid":123}
// SIGTERM / SIGINT stop it cleanly (show and live state saved, sockets closed).

import "./args.ts";
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { SOUND_HTTP_PORT } from "../../shared/soundProtocol.ts";
import { CloudSync } from "./cloud.ts";
import { Engine, UserError } from "./engine.ts";
import { lanAddresses, startHttp, type LogBook } from "./http.ts";
import { fromBridge, importSources, mergeImport, parseLiveStageShow, readShowPath, topLevelOnly } from "./importer.ts";
import { OscServer } from "./osc.ts";
import { ShowNetwork } from "./peers.ts";
import { StageNetNode } from "./stagenet.ts";
import { SOUND_PROTOCOL_VERSION } from "../../shared/soundProtocol.ts";
import { SOUND_API_VERSION } from "./spec.ts";
import { DATA_DIR, loadSettings, loadShow } from "./store.ts";
import { openAppWindow } from "./window.ts";

const HTTP_PORT = Number(process.env.SOUND_HTTP_PORT) || SOUND_HTTP_PORT;
/** --osc-port / SOUND_OSC_PORT win (tests); otherwise Settings → General → Network control decides. */
const OSC_PORT_FIXED = Number(process.env.SOUND_OSC_PORT) || null;
const READONLY_DESK = process.env.SOUND_DESK_READONLY === "1";
const VERSION = process.env.SOUND_APP_VERSION || (() => {
  try {
    return (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
})();

// ---------------------------------------------------------------- log (console, file, operator screen)

const LOG_FILE = join(DATA_DIR, "sound.log");
try {
  if (statSync(LOG_FILE).size > 2_000_000) renameSync(LOG_FILE, `${LOG_FILE}.1`);
} catch {
  /* no log yet */
}
const logBook: LogBook = { lines: [] };
let pushLog: (l: { at: number; msg: string }) => void = () => {};
// Whoever started the service (the desktop shell, a terminal) may go away and close our stdout. Writing to it
// then fails with EPIPE; without these listeners that is an uncaught error, which is logged, which writes to
// stdout again: a loop that ate a CPU and left the service unable to answer. The log file still gets every line.
let consoleOk = true;
process.stdout.on("error", () => (consoleOk = false));
process.stderr.on("error", () => (consoleOk = false));
function log(msg: string) {
  const line = { at: Date.now(), msg };
  logBook.lines.push(line);
  if (logBook.lines.length > 300) logBook.lines.splice(0, 100);
  const stamp = new Date(line.at).toLocaleTimeString();
  if (consoleOk) {
    try {
      console.log(`[sound ${stamp}] ${msg}`);
    } catch {
      consoleOk = false;
    }
  }
  try {
    appendFileSync(LOG_FILE, `${new Date(line.at).toISOString()} ${msg}\n`);
  } catch {
    /* disk full: the console still has it */
  }
  pushLog(line);
}

// A show must not stop because of one bad message.
process.on("uncaughtException", (e) => log(`unexpected error: ${e.stack ?? e.message}`));
process.on("unhandledRejection", (e) => log(`unexpected rejection: ${e instanceof Error ? e.stack ?? e.message : e}`));

// A show computer that nobody touches (LiveStage drives it over OSC) must not fall asleep mid-show: the Mac
// would stop this service with it. `caffeinate -i -w <pid>` holds off idle sleep for as long as this process
// lives and leaves with it, however it ends. The display may still sleep, and closing the lid still sleeps.
// SOUND_KEEP_AWAKE=0 turns it off.
if (process.platform === "darwin" && process.env.SOUND_KEEP_AWAKE !== "0") {
  try {
    const awake = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    awake.on("error", (e) => log(`keep awake: ${e.message}`));
    awake.unref();
  } catch (e) {
    log(`keep awake: ${e instanceof Error ? e.message : e}`);
  }
}

// ---------------------------------------------------------------- wiring

log(`StageMics ${VERSION} starting (data: ${DATA_DIR})${READONLY_DESK ? " — desk READ-ONLY" : ""}`);
const show = loadShow(log);
const settings = loadSettings(log);

let osc: OscServer | null = null;
let http: ReturnType<typeof startHttp> | null = null;
let cloud: CloudSync | null = null;
let stagenet: StageNetNode | null = null;
let shownet: ShowNetwork | null = null;

const engine = new Engine(
  show,
  settings,
  {
    change(what) {
      http?.broadcast(what);
      if (what.settings) cloud?.reconfigure();
      if (what.show || what.runtime) cloud?.changed();
      stagenet?.changed();
    },
    mic: (n, name, live) => osc?.mic(n, name, live),
    cue: (sceneId, cue) => osc?.cue(sceneId, cue),
    meters: (frame) => http?.sendMeters(frame),
    log,
  },
  VERSION,
  READONLY_DESK,
);

engine.hooks.importSources = async () => ({ ...(await importSources()), network: shownet?.liveStagePeers() ?? [] });
engine.hooks.importLiveStage = async (a) => {
  const from = String(a.from ?? "local");
  let inc;
  if (from === "bridge") inc = await fromBridge();
  else if (from === "network") {
    if (!shownet) throw new UserError("The show network is off on this computer");
    inc = await shownet.liveStageScenes(a);
  }
  else if (from === "json") {
    if (typeof a.json !== "string") throw new UserError("json is required");
    let raw: unknown;
    try {
      raw = JSON.parse(a.json);
    } catch {
      throw new UserError("That file is not JSON");
    }
    inc = parseLiveStageShow(raw, typeof a.name === "string" ? a.name : "uploaded show file");
  } else if (from === "file") {
    if (typeof a.path !== "string" || !a.path) throw new UserError("path is required");
    inc = readShowPath(a.path);
  } else {
    const src = await importSources();
    if (!src.local) throw new UserError("No LiveStage show on this computer");
    inc = readShowPath(src.local.path);
  }
  if (!inc.scenes.length) throw new UserError("That show has no scenes");
  // Top level only: one scene per LiveStage group. Asked for, or kept from the last import that did it.
  const topLevel = a.topLevel === true || (a.topLevel === undefined && engine.show.scenes.some((s) => s.aliases?.length));
  if (topLevel) inc = topLevelOnly(inc);
  const merged = mergeImport(engine.show, inc);
  const next = merged.show;
  const report: typeof merged.report & { deleted?: string[]; topLevel?: boolean } = { ...merged.report, topLevel };
  // The live scene was one of a group's scenes: it is now that group's scene (nothing is sent to the desk).
  const live = engine.rt.activeSceneId;
  const into = live ? next.scenes.find((s) => s.aliases?.includes(live)) : undefined;
  // Replace: scenes LiveStage no longer has are deleted, not kept as "Gone from LiveStage" (never the live one).
  if (a.replace === true) {
    const keep = into ? null : live;
    report.deleted = next.scenes.filter((s) => s.removed && s.id !== keep).map((s) => s.code);
    next.scenes = next.scenes.filter((s) => !s.removed || s.id === keep);
    next.scenes.forEach((s, i) => (s.order = i + 1));
  }
  if (a.dryRun === true) return { dryRun: true, ...report };
  if (into) {
    engine.rt.activeSceneId = into.id;
    engine.rt.selectedSceneId = into.id;
  }
  engine.replaceShow(next);
  cloud?.reconfigure();
  log(`imported ${inc.scenes.length} ${topLevel ? "top-level " : ""}scenes from ${inc.via}: ${report.added.length} new, ${report.updated.length} changed, ${report.removed.length} gone from LiveStage${report.deleted ? ` (${report.deleted.length} deleted)` : ""}`);
  return report;
};

const refreshLan = () => {
  const next = lanAddresses();
  if (JSON.stringify(next) !== JSON.stringify(engine.rt.lan)) {
    engine.rt.lan = next;
    http?.broadcast({ show: false, settings: true, runtime: true });
  }
};
engine.rt.lan = lanAddresses();
setInterval(refreshLan, 15000).unref();

// The show network (StageNet, shared/stagenet.ts): announce this StageMics, list the others, move shows.
if (process.env.SOUND_STAGENET !== "off") {
  stagenet = new StageNetNode({
    dataDir: DATA_DIR,
    log,
    changed: () => shownet?.sync(),
    onPairAsk: (m, from, reply) => shownet?.shader.incoming(m, from, reply),
    here: () => {
      const d = engine.settings.desk;
      const deskOn = d.mode === "desk" && !READONLY_DESK;
      const connected = deskOn && engine.rt.desk.status === "connected";
      const ls = engine.rt.livestage;
      return {
        app: "stagemics",
        version: VERSION,
        ports: { http: HTTP_PORT, ...(engine.rt.osc.status === "listening" ? { osc: engine.rt.osc.port } : {}) },
        protocols: { stagenet: 1, sound: SOUND_PROTOCOL_VERSION, api: SOUND_API_VERSION },
        show: engine.show.name,
        showMachine: connected,
        busy: shownet?.busy() ?? null,
        ...(engine.rt.manual?.on ? { takeover: true } : {}),
        status: (engine.rt.manual?.on ? "MANUAL TAKEOVER · " : "") + (d.mode === "dry" ? "Dry run (no desk)" : READONLY_DESK ? `Desk read-only · ${d.host}` : `Desk ${engine.rt.desk.status} · ${d.host}`),
        links: [
          { to: "dlive", target: `${d.host}:${d.port}`, ok: d.mode === "dry" ? null : engine.rt.desk.status === "connected" },
          ...(ls.lastAt && ls.from ? [{ to: "livestage", target: ls.from, ok: Date.now() - ls.lastAt < 60_000 }] : []),
          ...(engine.settings.shader.enabled ? [{ to: "shader", target: `${engine.settings.shader.host}:${engine.settings.shader.port}`, ok: engine.rt.shader.state === "connected" ? true : engine.rt.shader.state === "connecting" ? null : false }] : []),
        ],
      };
    },
  });
  shownet = new ShowNetwork({ engine, node: stagenet, httpPort: HTTP_PORT, log, changed: () => engine.runtimeChanged() });
  engine.rt.network = shownet.rt;
  engine.hooks.network = (cmd, a) => shownet!.run(cmd, a);
  void stagenet.start().then(() => shownet?.sync());
}

http = startHttp(engine, HTTP_PORT, logBook, log, () => shownet);
pushLog = (l) => http?.sendLog(l);
/** (Re)open the OSC listener from the settings. A port that is taken is reported on screen, not fatal. */
async function startOsc() {
  osc?.close();
  osc = null;
  const port = OSC_PORT_FIXED ?? engine.settings.network.oscPort;
  engine.rt.osc = { status: "off", port, error: null };
  if (engine.settings.network.oscEnabled || OSC_PORT_FIXED) {
    const s = new OscServer(engine, port, log);
    try {
      await s.ready;
      osc = s;
      engine.rt.osc = { status: "listening", port, error: null };
    } catch (e) {
      s.close();
      const msg = e instanceof Error ? e.message : String(e);
      engine.rt.osc = { status: "error", port, error: /EADDRINUSE/.test(msg) ? `UDP ${port} is in use by another program` : msg };
      log(`network control: ${engine.rt.osc.error}`);
    }
  }
  http?.broadcast({ show: false, settings: false, runtime: true });
}
engine.hooks.restartOsc = startOsc;
cloud = new CloudSync(engine, log);
cloud.reconfigure();
// Recordings a crash left open are closed (and the newest carried on) before the Dante input starts.
void engine.rec
  .init()
  .catch((e) => log(`recorder: ${e instanceof Error ? e.message : e}`))
  .finally(() => engine.configureAudio());
engine.shader.configure();

const url = `http://localhost:${HTTP_PORT}`;
Promise.all([new Promise((r) => http!.server.once("listening", r)), startOsc()])
  .then(() => {
    console.log(`SOUND_READY ${JSON.stringify({ url, http: HTTP_PORT, osc: engine.rt.osc.port, data: DATA_DIR, pid: process.pid })}`);
    if (process.argv.includes("--open")) openAppWindow(url, log);
  })
  .catch((e) => {
    log(`could not start: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });

// ---------------------------------------------------------------- shutdown

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  log("stopping");
  cloud?.stop();
  stagenet?.close();
  shownet?.close();
  // The desktop app waits 3 s before it kills the service: finish the recording's files well within that.
  const done = Promise.race([engine.shutdown(), new Promise((r) => setTimeout(r, 2000))]);
  osc?.close();
  http?.close();
  void done.finally(() => setTimeout(() => process.exit(0), 100));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
