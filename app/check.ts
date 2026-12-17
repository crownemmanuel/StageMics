#!/usr/bin/env node
// End-to-end check of StageMics against the pretend desk (scripts/fake-dlive.ts). Never touches a real
// desk: it starts its own fake desk, its own service (scratch data folder, test ports) and drives it the way
// LiveStage (OSC), the operator (API), the backstage page (WebSocket), the desk surface (a second TCP client)
// and an agent (MCP) would. The Dante input is the built-in test signal: it checks the no-signal alerts, a
// recording (per character, following the mutes, across a mic change), its export and a crash mid-recording.
// A pretend Shader (scripts/fake-shader.ts) checks the scene markers sent to the video recorder.
// The mic chart: its conflict rules as plain functions, then push → edit → pull against a Firebase emulator
// this check starts on its own ports (SOUND_CHECK_EMU=host:dbPort:authPort reuses one already running there;
// SOUND_CHECK_NO_EMULATOR=1 skips that part).
//
//   node app/check.ts [--keep]   (--keep leaves the scratch folder for a look)

import { spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { createServer, Socket, type AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DliveParser, dbToLevel, dliveFader, dliveMute, type DliveEvent } from "../shared/dlive.ts";
import { SOUND_OSC, SOUND_OSC_REPLY, SOUND_PROTOCOL_VERSION } from "../shared/soundProtocol.ts";
import { decodeOsc, encodeOsc, type OscMessage } from "./server/osc.ts";
import { readWavInfo } from "./server/wav.ts";
import { FakeShader } from "../scripts/fake-shader.ts";
import { assignMic, effectiveMic } from "./server/logic.ts";
import { chartIssues, packMoves, packTimeline, planImport, planPull, sheetRows, type ChartAssign, type ChartShow } from "./server/micchart.ts";
import { readXlsxSheet } from "./server/xlsx.ts";
import { emulatorPorts, migrateShow } from "./server/model.ts";

const here = dirname(fileURLToPath(import.meta.url));
// Override with SOUND_CHECK_HTTP / _OSC / _DESK when something else on this computer holds these ports.
const DESK_PORT = Number(process.env.SOUND_CHECK_DESK ?? 51399);
const HTTP = Number(process.env.SOUND_CHECK_HTTP ?? 1460);
const OSC = Number(process.env.SOUND_CHECK_OSC ?? 1461);
const SHADER = Number(process.env.SOUND_CHECK_SHADER ?? 1462);
let fake: FakeShader | null = null;
const data = mkdtempSync(join(tmpdir(), "sound-check-"));
const recDir = join(data, "rec");
writeFileSync(join(data, "settings.json"), JSON.stringify({ version: 1, desk: { host: "127.0.0.1", port: DESK_PORT, baseChannel: 12, mode: "desk" }, audio: { source: "test", feedFollowsMutes: false }, recorder: { folder: recDir } }));

let failures = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  if (!cond) failures++;
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return true;
    await sleep(50);
  }
  return false;
}

const procs: ChildProcess[] = [];
function start(file: string, args: string[], env: Record<string, string> = {}) {
  const p = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  procs.push(p);
  p.stdout!.on("data", () => {});
  p.stderr!.on("data", (d) => process.env.CHECK_VERBOSE && process.stderr.write(d));
  return p;
}
const startDesk = () => start(join(here, "..", "scripts", "fake-dlive.ts"), ["--port", String(DESK_PORT), "--quiet"]);

// ---------------------------------------------------------------- the pieces

/** A minimal .xlsx (stored, uncompressed zip) with one tab, to test the reader. */
function makeXlsx(tab: string, rows: (string | number)[][]): Uint8Array {
  const strings: string[] = [];
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const cells = rows.map((r, i) => `<row r="${i + 1}">${r.map((v, j) => {
    const ref = `${String.fromCharCode(65 + j)}${i + 1}`;
    if (typeof v === "number") return `<c r="${ref}"><v>${v}.0</v></c>`;
    if (v === "") return `<c r="${ref}"/>`;
    strings.push(v);
    return `<c r="${ref}" t="s"><v>${strings.length - 1}</v></c>`;
  }).join("")}</row>`).join("");
  const files: [string, string][] = [
    ["xl/workbook.xml", `<workbook><sheets><sheet name="Other" sheetId="1" r:id="rId1"/><sheet name="${tab}" sheetId="2" r:id="rId2"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`],
    ["xl/sharedStrings.xml", `<sst>${strings.map((t, i) => (i === 0 ? `<si><r><t>${esc(t.slice(0, 5))}</t></r><r><t xml:space="preserve">${esc(t.slice(5))}</t></r></si>` : `<si><t>${esc(t)}</t></si>`)).join("")}</sst>`],
    ["xl/worksheets/sheet1.xml", `<worksheet><sheetData/></worksheet>`],
    ["xl/worksheets/sheet2.xml", `<worksheet><sheetData>${cells}</sheetData></worksheet>`],
  ];
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let off = 0;
  for (const [name, text] of files) {
    const n = enc.encode(name);
    const d = enc.encode(text);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true);
    h.setUint32(18, d.length, true);
    h.setUint32(22, d.length, true);
    h.setUint16(26, n.length, true);
    parts.push(new Uint8Array(h.buffer), n, d);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint32(20, d.length, true);
    c.setUint32(24, d.length, true);
    c.setUint16(28, n.length, true);
    c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), n);
    off += 30 + n.length + d.length;
  }
  const cdSize = central.reduce((t, x) => t + x.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true);
  e.setUint32(16, off, true);
  const all = [...parts, ...central, new Uint8Array(e.buffer)];
  const out = new Uint8Array(all.reduce((t, x) => t + x.length, 0));
  let p = 0;
  for (const x of all) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}


// The Firebase emulator for the mic chart (Auth + Realtime Database with firebase/database.rules.json). It
// takes ~10 s to start, so it boots in the background while the desk checks run.
const EMU = emulatorPorts(process.env.SOUND_CHECK_EMU ?? "127.0.0.1:9470:9479");
const EMU_HOST = `${EMU.host}:${EMU.db}:${EMU.auth}`;
const emuUp = async () => {
  try {
    return (await fetch(`http://${EMU.host}:${EMU.db}/.json?ns=x`, { signal: AbortSignal.timeout(1000) })).status > 0;
  } catch {
    return false;
  }
};
let emulator: ChildProcess | null = null;
const emuLog: string[] = [];
if (!process.env.SOUND_CHECK_NO_EMULATOR && !(await emuUp())) {
  const dir = join(data, "firebase");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "database.rules.json"), readFileSync(join(here, "..", "firebase", "database.rules.json")));
  writeFileSync(join(dir, "firebase.json"), JSON.stringify({ database: { rules: "database.rules.json" }, emulators: { auth: { port: EMU.auth }, database: { port: EMU.db }, ui: { enabled: false }, singleProjectMode: true } }));
  emulator = spawn(process.platform === "win32" ? "npx.cmd" : "npx", ["-y", "firebase-tools@15.34.0", "emulators:start", "--only", "auth,database", "--project", "demo-mics"], { cwd: dir, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  emulator.stdout!.on("data", (d) => emuLog.push(String(d)));
  emulator.stderr!.on("data", (d) => emuLog.push(String(d)));
  emulator.on("error", (e) => emuLog.push(e.message));
}

let desk = startDesk();
await sleep(400);
const startService = () => start(join(here, "server", "main.ts"), [], { SOUND_DATA_DIR: data, SOUND_HTTP_PORT: String(HTTP), SOUND_OSC_PORT: String(OSC), SOUND_STAGENET_PORT: process.env.SOUND_CHECK_STAGENET ?? "51449", SLS_AGENT_PORT: "51431" });
let service = startService();

async function api(cmd: string, args: Record<string, unknown> = {}) {
  const r = await fetch(`http://127.0.0.1:${HTTP}/api/cmd`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cmd, args }) });
  return (await r.json()) as { ok: boolean; result?: any; error?: string };
}
const status = async () => (await (await fetch(`http://127.0.0.1:${HTTP}/api/status`)).json()) as { desk: { status: string }; mics: { mic: number; live?: boolean; deskName?: string; fx?: string; waiting?: boolean }[]; cue: { n: number } | null };
const micLive = async (n: number) => (await status()).mics.find((m) => m.mic === n)?.live;
const signal = async (n: number) => ((await status()) as unknown as { mics: { mic: number; signal?: boolean }[] }).mics.find((m) => m.mic === n)?.signal;
const answers = () => until(async () => {
  try {
    return (await fetch(`http://127.0.0.1:${HTTP}/api/ping`)).ok;
  } catch {
    return false;
  }
}, 5000);

/** Is there sound (any non-zero sample) in [from, to) seconds of a mono 24-bit WAV? `all`: in every 20 ms of it. */
async function wavSound(path: string, from: number, to: number, all = false) {
  const info = await readWavInfo(path);
  const a = Math.max(0, Math.floor(from * info.rate));
  const b = Math.min(info.frames, Math.ceil(to * info.rate));
  if (b <= a) return false;
  const buf = Buffer.alloc((b - a) * 3);
  const fd = openSync(path, "r");
  readSync(fd, buf, 0, buf.length, info.dataOffset + a * 3);
  closeSync(fd);
  const win = Math.round(info.rate * 0.02) * 3;
  let windows = 0;
  let loud = 0;
  for (let w = 0; w < buf.length; w += win) {
    windows++;
    for (let i = w; i < Math.min(buf.length, w + win); i++) if (buf[i]) {
      loud++;
      break;
    }
  }
  return all ? loud === windows : loud > 0;
}
/** "Mary" → <dir>/NN Mary.wav (exports number the files in show order). */
const exported = (dir: string, name: string) => {
  const f = existsSync(dir) ? readdirSync(dir).find((x) => x.endsWith(` ${name}.wav`)) : undefined;
  return f ? join(dir, f) : join(dir, `?? ${name}.wav`);
};
const wavSeconds = async (path: string) => {
  const i = await readWavInfo(path);
  return i.frames / i.rate;
};

/** "The desk surface": a second client that sees every change the app makes (the desk relays them). */
const surfaceEvents: DliveEvent[] = [];
let surface: Socket = new Socket();
function connectSurface() {
  surface = new Socket();
  const parser = new DliveParser(12);
  surface.on("data", (b: Buffer) => surfaceEvents.push(...parser.push(b)));
  surface.on("error", () => {});
  surface.connect(DESK_PORT, "127.0.0.1");
}
connectSurface();
const sawMute = (input: number, muted: boolean) => surfaceEvents.some((e) => e.type === "mute" && e.channel.kind === "input" && e.channel.number === input && e.muted === muted);

/** "LiveStage": OSC over UDP, collecting replies. */
const replies: OscMessage[] = [];
const udp = createSocket("udp4");
udp.on("message", (b) => replies.push(...decodeOsc(b)));
await new Promise<void>((r) => udp.bind(0, "127.0.0.1", () => r()));
const osc = (address: string, ...args: (string | number)[]) => udp.send(encodeOsc(address, args), OSC, "127.0.0.1");

try {
  ok("service answers", await answers());
  ok("desk connected", await until(async () => (await status()).desk.status === "connected", 5000));
  ok("desk names read (mic 1 = In 77 Drama1, mic 12 = Dram12)", await until(async () => {
    const s = await status();
    return s.mics[0].deskName === "Drama1" && s.mics[11].deskName === "Dram12";
  }));
  ok("mic state read from the desk (all muted)", await until(async () => (await status()).mics.every((m) => m.live === false)));

  // ---- choosing the desk it is already on: nothing the desk reported is forgotten
  await api("settings.desk", { mode: "desk" });
  await sleep(300);
  const same = await status();
  ok("choosing the same desk again keeps the mic states", same.desk.status === "connected" && same.mics.every((m) => m.live === false));

  // ---- someone rides faders on the desk: another channel's is no news for the screens, a mic's is told at a steady pace
  const opWs = new WebSocket(`ws://127.0.0.1:${HTTP}/ws?role=operator`);
  let patches = 0;
  opWs.on("message", (m) => {
    if (String(m).startsWith('{"t":"patch"')) patches++;
  });
  await new Promise((r) => opWs.once("open", r));
  const ride = async (input: number) => {
    await sleep(300);
    patches = 0;
    for (let i = 0; i < 60; i++) {
      surface.write(Uint8Array.from(dliveFader(11, { kind: "input", number: input }, 30 + i)));
      await sleep(8);
    }
    await sleep(200);
    return patches;
  };
  const other = await ride(1);
  ok("a fader ridden on a channel the show does not use is not sent to the screens", other <= 5, `${other} state patches for 60 moves`);
  const mine = await ride(77);
  const fader77 = ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).runtime.channels["input:77"]?.fader;
  ok("a mic's fader ridden on the desk reaches the screens, a few times a second", mine >= 2 && mine <= 30 && fader77 === 89, `${mine} state patches for 60 moves, fader ${fader77}`);
  opWs.close();

  // ---- OSC from LiveStage
  osc(SOUND_OSC.ping, 1);
  ok("/sound/ping → /sound/hello", await until(() => replies.some((m) => m.address === SOUND_OSC_REPLY.hello && m.args[0] === SOUND_PROTOCOL_VERSION && m.args[2] === 1)));
  // ---- the catalog (protocol v2): LiveStage picks StageMics' own scenes and cues, by id
  const hello = replies.find((m) => m.address === SOUND_OSC_REPLY.hello)!;
  ok("hello carries the catalog revision", typeof hello.args[3] === "number" && (hello.args[3] as number) > 0, JSON.stringify(hello.args));
  const port = (udp.address() as { port: number }).port;
  replies.length = 0;
  osc(SOUND_OSC.catalog, port);
  ok("/sound/catalog: begin … end arrives", await until(() => replies.some((m) => m.address === SOUND_OSC_REPLY.catalogEnd)));
  const cb = replies.find((m) => m.address === SOUND_OSC_REPLY.catalogBegin)!;
  const cScenes = replies.filter((m) => m.address === SOUND_OSC_REPLY.catalogScene);
  const cCues = replies.filter((m) => m.address === SOUND_OSC_REPLY.catalogCue);
  ok("… with every scene and cue it announced, and the same revision as hello", !!cb && cb.args[1] === cScenes.length && cb.args[2] === cCues.length && cb.args[0] === hello.args[3] && replies.find((m) => m.address === SOUND_OSC_REPLY.catalogEnd)!.args[0] === hello.args[3], `${cScenes.length} scenes, ${cCues.length} cues`);
  osc(SOUND_OSC.sceneActivate, "demo_7");
  ok("/sound/scene/activate demo_7: Mary + Martha live on the desk", await until(() => sawMute(77, false) && sawMute(80, false)));
  ok("… Gabriel stays muted", !sawMute(79, false));
  const cueQ2 = cCues.find((m) => m.args[0] === "demo_7" && m.args[1] === 2)!;
  osc(SOUND_OSC.cueGo, "demo_7", cueQ2.args[2] as string);
  ok("Go to cue by cue id (from the catalog)", await until(async () => (await status()).cue?.n === 2), String(cueQ2?.args[2]));
  osc(SOUND_OSC.sceneActivate, "demo_7");
  await until(async () => (await status()).cue?.n === 1);
  // ---- Manual takeover: remote show commands are ignored (counted), the operator still runs the show
  const mt = await api("manual.set", { on: true });
  ok("manual takeover on", mt.ok && mt.result.on === true);
  osc(SOUND_OSC.ping, SOUND_PROTOCOL_VERSION);
  ok("… hello says so (5th value 1)", await until(() => replies.some((m) => m.address === SOUND_OSC_REPLY.hello && m.args[4] === 1)));
  osc(SOUND_OSC.sceneActivate, "demo_4");
  ok("… LiveStage's scene change is ignored and counted", await until(async () => ((await status()) as any).manual.ignored >= 1) && ((await status()) as any).activeScene?.id === "demo_7");
  const viaApi = await api("cue.go", { scene: "demo_7", cue: 2 });
  ok("… the API is refused too, with a reason", !viaApi.ok && /Manual takeover/.test(viaApi.error ?? "") && (await status()).cue?.n === 1);
  const mcpOff = await fetch(`http://127.0.0.1:${HTTP}/api/cmd`, { method: "POST", headers: { "Content-Type": "application/json", "X-Sound-Source": "mcp" }, body: JSON.stringify({ cmd: "manual.set", args: { on: false } }) }).then((r) => r.json()) as { ok: boolean };
  ok("… an agent cannot end it", !mcpOff.ok && ((await status()) as any).manual.on === true);
  await api("manual.set", { on: false });
  osc(SOUND_OSC.sceneActivate, "demo_7");
  osc(SOUND_OSC.cueGo, "demo_7", 1);
  ok("… off again: LiveStage's commands work", await until(async () => ((await status()) as any).manual.on === false && (await status()).cue?.n === 1));
  ok("… /sound/state/mic replies (1 Mary 1)", await until(() => replies.some((m) => m.address === SOUND_OSC_REPLY.mic && m.args[0] === 1 && m.args[1] === "Mary" && m.args[2] === 1)));
  ok("… /sound/state/cue demo_7 1", replies.some((m) => m.address === SOUND_OSC_REPLY.cue && m.args[0] === "demo_7" && m.args[1] === 1));

  osc(SOUND_OSC.cueGo, "demo_7", 2);
  ok("/sound/cue/go demo_7 2: Gabriel live, Martha muted", await until(() => sawMute(79, false) && sawMute(80, true)));
  ok("… Heaven fades In 79 into FX send 3 up to 0 dB", await until(() => surfaceEvents.some((e) => e.type === "send" && e.from.number === 79 && e.to.kind === "monoFxSend" && e.to.number === 3 && e.level === 0x6b), 3500));
  ok("… and FX send 2 to −5 dB", await until(() => surfaceEvents.some((e) => e.type === "send" && e.from.number === 79 && e.to.number === 2 && e.level === 0x61)));

  // ---- someone on the desk surface
  surface.write(Uint8Array.from(dliveMute(11, { kind: "input", number: 77 }, true)));
  ok("mute on the desk surface → app shows Mary muted", await until(async () => (await micLive(1)) === false));
  ok("… and tells LiveStage (1 Mary 0)", await until(() => replies.some((m) => m.address === SOUND_OSC_REPLY.mic && m.args[0] === 1 && m.args[2] === 0)));
  osc(SOUND_OSC.restore);
  ok("/sound/restore puts Mary back live", await until(async () => (await micLive(1)) === true));

  osc(SOUND_OSC.mic, "martha", 1);
  ok("/sound/mic martha 1 (by name)", await until(async () => (await micLive(4)) === true));
  osc(SOUND_OSC.mic, "4", 0);
  ok("/sound/mic 4 0 (by number)", await until(async () => (await micLive(4)) === false));
  osc(SOUND_OSC.fx, "Gabriel", "Echo", "full");
  ok("/sound/fx Gabriel Echo full", await until(async () => (await status()).mics[2].fx === "Echo"));
  ok("… FX send 3 at +6 dB", await until(() => surfaceEvents.some((e) => e.type === "send" && e.from.number === 79 && e.to.number === 3 && e.level === 0x77), 2500));
  ok("… HALL send fades back to −inf", await until(() => surfaceEvents.some((e) => e.type === "send" && e.from.number === 79 && e.to.number === 2 && e.level === 0), 3500));
  osc(SOUND_OSC.fx, "3", "none");
  ok("/sound/fx 3 none: DELAY send back to −inf", await until(() => surfaceEvents.filter((e) => e.type === "send" && e.from.number === 79 && e.to.number === 3).at(-1)?.type === "send" && (surfaceEvents.filter((e) => e.type === "send" && e.from.number === 79 && e.to.number === 3).at(-1) as { level: number }).level === 0, 3500));

  osc(SOUND_OSC.cueNext);
  ok("/sound/cue/next → Q3", await until(async () => (await status()).cue?.n === 3));
  const bad = await api("cue.go", { scene: "demo_7", cue: 9 });
  ok("a cue that does not exist is refused", !bad.ok && /no cue 9/.test(bad.error ?? ""), bad.error);

  // ---- stray mic + panic
  surface.write(Uint8Array.from(dliveMute(11, { kind: "input", number: 88 }, false)));
  ok("mic 12 opened on the surface shows live", await until(async () => (await micLive(12)) === true));
  osc(SOUND_OSC.panic);
  ok("/sound/panic: every mic muted on the desk", await until(async () => (await status()).mics.every((m) => m.live === false)));
  ok("… the surface saw In 88 muted", sawMute(88, true));
  // ---- unmute scene: the opposite of MUTE ALL, for the live scene's cast only
  const um = await api("scene.unmuteAll", {});
  ok("scene.unmuteAll: every mic of the live scene (demo_7) back live on the desk", um.ok && um.result.scene === "demo_7" && um.result.unmuted.length >= 3 && (await until(async () => {
    const s = await status();
    return um.result.unmuted.every((n: number) => s.mics.find((m) => m.mic === n)?.live === true);
  })) && sawMute(77, false) && sawMute(79, false) && sawMute(80, false), JSON.stringify(um.result ?? um.error));
  ok("… a mic not in the scene (12) stays muted", (await micLive(12)) === false);
  osc(SOUND_OSC.panic);
  await until(async () => (await status()).mics.every((m) => m.live === false));

  osc(SOUND_OSC.sceneActivate, "demo_12");
  await until(async () => (await status()).cue?.n === 1);
  osc(SOUND_OSC.sceneEnd);
  ok("/sound/scene/end", await until(async () => (await status()).cue === null));
  const umNone = await api("scene.unmuteAll", {});
  ok("scene.unmuteAll with no scene live is refused, nothing opens", !umNone.ok && /No scene is live/.test(umNone.error ?? "") && (await status()).mics.every((m) => m.live !== true), umNone.error);

  // ---- backstage page (WebSocket, LAN role)
  const bs = new WebSocket(`ws://127.0.0.1:${HTTP}/ws?role=backstage`);
  const bsMsgs: any[] = [];
  bs.on("message", (m) => bsMsgs.push(JSON.parse(String(m))));
  await new Promise((r) => bs.once("open", r));
  ok("backstage gets the scenes", await until(() => bsMsgs.some((m) => m.t === "backstage" && m.view.scenes.length > 3)));
  bs.send(JSON.stringify({ t: "cmd", id: 1, cmd: "assign", args: { scene: "demo_7", character: "ch_mary", mic: 3 } }));
  ok("backstage assign: Mary → mic 3 swaps with Gabriel", await until(() => bsMsgs.some((m) => m.t === "backstage" && m.view.scenes.find((s: any) => s.id === "demo_7")?.mics.ch_mary === 3 && m.view.scenes.find((s: any) => s.id === "demo_7")?.mics.ch_gabriel === 1)));
  bs.send(JSON.stringify({ t: "cmd", id: 2, cmd: "panic", args: {} }));
  ok("backstage cannot run panic", await until(() => bsMsgs.some((m) => m.t === "res" && m.id === 2 && !m.ok)));
  bs.send(JSON.stringify({ t: "cmd", id: 3, cmd: "scene.confirm", args: { scene: "demo_7", by: "Sam" } }));
  ok("backstage confirm", await until(() => bsMsgs.some((m) => m.t === "backstage" && m.view.scenes.find((s: any) => s.id === "demo_7")?.checked?.by === "Sam")));
  // ---- green room TV (same feed): look set by the stage manager, scene now / next follow the show
  ok("green room: the feed says how the TV looks (key green #008000 by default)", bsMsgs.some((m) => m.t === "backstage" && m.view.greenroom?.layout && m.view.greenroom.background === "#008000"));
  bs.send(JSON.stringify({ t: "cmd", id: 4, cmd: "greenroom.set", args: { layout: "lower", background: "#008000", showNextCast: false } }));
  ok("green room: the stage manager (backstage page) changes the look, all screens see it", await until(() => bsMsgs.some((m) => m.t === "backstage" && m.view.greenroom?.layout === "lower" && m.view.greenroom.background === "#008000" && m.view.greenroom.showNextCast === false)));
  const badGr = await api("greenroom.set", { layout: "sideways", background: "green; x" });
  ok("green room: odd values are ignored (layout and colour stay)", badGr.ok && badGr.result.layout === "lower" && badGr.result.background === "#008000", JSON.stringify(badGr.result));
  const allGr = await api("greenroom.set", { layout: "lowerAll" });
  ok("green room: the lower third with every name (lowerAll) is a layout", allGr.ok && allGr.result.layout === "lowerAll" && allGr.result.background === "#008000", JSON.stringify(allGr.result));
  const actGr = await api("greenroom.set", { showActors: true });
  ok("green room: actor names is a toggle (off by default), other settings kept", allGr.result.showActors === false && actGr.ok && actGr.result.showActors === true && actGr.result.layout === "lowerAll", JSON.stringify(actGr.result));
  await api("greenroom.set", { showActors: false });
  await api("scene.activate", { scene: "demo_7" });
  ok("green room: on stage now = the live scene, next = the one after it", await until(() => bsMsgs.some((m) => m.t === "backstage" && m.view.greenroom?.now?.id === "demo_7" && m.view.greenroom.next && m.view.greenroom.next.id !== "demo_7" && m.view.greenroom.now.cast.length > 0)));
  await api("scene.end");
  ok("green room: between scenes nothing is on stage", await until(() => bsMsgs.some((m) => m.t === "backstage" && m.view.greenroom?.now === null && m.view.greenroom.next)));
  await api("greenroom.set", { layout: "full", background: "#0B0D12", showNextCast: true });
  const grPage = await fetch(`http://127.0.0.1:${HTTP}/greenroom`);
  ok("green room page is served on the show network", grPage.ok && (await grPage.text()).includes("greenroom"));
  {
    // Non-speaking cast: in the scene, on the green room TV, never on a mic.
    const crowd = (await api("character.save", { name: "Crowd Woman", gender: "female", defaultMic: 3, nonSpeaking: true })).result.id as string;
    const sc7 = () => api("scenes.list").then((r) => (r.result as { id: string; cast: { id: string }[]; walkOns?: { id: string }[] }[]).find((x) => x.id === "demo_7")!);
    const before = await sc7();
    await api("scene.cast", { scene: "demo_7", cast: [...before.cast.map((c) => c.id), crowd] });
    const after = await sc7();
    ok("non-speaking: added to a scene they are a walk-on, not in the mic'd cast", !after.cast.some((c) => c.id === crowd) && !!after.walkOns?.some((c) => c.id === crowd) && after.cast.length === before.cast.length, JSON.stringify(after));
    await api("scene.activate", { scene: "demo_7" });
    ok("non-speaking: on the green room TV with no mic", await until(() => bsMsgs.some((m) => m.t === "backstage" && m.view.greenroom?.now?.id === "demo_7" && m.view.greenroom.now.cast.some((p: { id: string; mic: number | null; silent?: boolean }) => p.id === crowd && p.mic === null && p.silent))));
    ok("non-speaking: not in the backstage mic view", bsMsgs.filter((m) => m.t === "backstage").at(-1)!.view.scenes.every((s: { cast: string[] }) => !s.cast.includes(crowd)));
    await api("scene.end");
    await api("character.save", { id: crowd, name: "Crowd Woman", nonSpeaking: false });
    const speaking = await sc7();
    ok("non-speaking off: they join the scene's mic'd cast", speaking.cast.some((c) => c.id === crowd) && !speaking.walkOns?.length, JSON.stringify(speaking));
    await api("scene.activate", { scene: "demo_7" });
    const refuse = await api("character.save", { id: crowd, name: "Crowd Woman", nonSpeaking: true });
    ok("non-speaking: refused while they are in the live scene's cast", !refuse.ok, JSON.stringify(refuse));
    await api("scene.end");
    await api("character.remove", { id: crowd });
    const gone = await sc7();
    ok("non-speaking: deleting the character clears them from the scene", gone.cast.length === before.cast.length && !gone.walkOns);
  }
  bs.close();
  const bsOp = new WebSocket(`ws://127.0.0.1:${HTTP}/ws?role=operator`);
  ok("operator WebSocket from this computer is allowed", await new Promise((r) => { bsOp.once("open", () => r(true)); bsOp.once("error", () => r(false)); }));
  bsOp.close();

  // ---- mapping from desk names
  await api("mics.set", { mics: [{ n: 1, channel: 50 }] });
  const det = await api("mics.detect");
  ok("detect from desk maps mic 1 back to In 77 (Drama1)", det.ok && det.result.changed.some((c: any) => c.mic === 1 && c.channel === 77), JSON.stringify(det.result ?? det.error));

  // ---- an effect cleared while the desk is off the network must not stay on the mic
  const sendOnDesk = async (key: string) => {
    await api("desk.refresh");
    await sleep(500);
    return ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).runtime.sends[key] as number | undefined;
  };
  await api("fx", { who: 5, preset: "Echo" });
  ok("Echo on mic 5 (In 81 into FX send 3 at 0 dB)", await until(() => surfaceEvents.some((e) => e.type === "send" && e.from.number === 81 && e.to.number === 3 && e.level === 0x6b), 3000));
  surface.write(Uint8Array.from([0xf0, 0x7d, 0x41, 0x57, 3, 0xf7])); // the pretend desk leaves for 3 s and keeps its state
  ok("… the desk drops off the network", await until(async () => (await status()).desk.status !== "connected", 3000));
  await api("fx", { who: 5, preset: "none" });
  await sleep(1900); // the whole 1.5 s fade out happens while the desk is away
  ok("… and comes back", await until(async () => (await status()).desk.status === "connected", 15000));
  connectSurface();
  const back = await sendOnDesk("input:81>monoFxSend:3");
  ok("… the effect cleared meanwhile is off on the desk (send at −inf)", back === 0, `send level ${back}`);

  // ---- the desk goes away and comes back
  desk.kill();
  ok("desk loss is noticed", await until(async () => (await status()).desk.status !== "connected", 3000));
  await api("mic", { who: "Joseph", live: true });
  ok("a mic change while the desk is away waits", (await status()).mics[1].waiting === true);
  desk = startDesk();
  ok("desk reconnects", await until(async () => (await status()).desk.status === "connected", 12000));
  ok("… the waiting change goes out (Joseph live on the new desk)", await until(async () => (await micLive(2)) === true, 3000));
  connectSurface();

  // ---- saved levels per scene, recalled when a scene goes live, with tonight's trims
  // Mics are In 76 + n. Since the backstage swap, scene 7 has Gabriel on mic 1 and Mary on mic 3; scenes 4 and 17 have Mary on mic 1.
  {
    osc(SOUND_OSC.panic);
    await api("scene.end");
    const faderOf = async (input: number) => ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).runtime.channels[`input:${input}`]?.fader as number | undefined;
    const lv = async () => ((await status()) as any).levels as { recall: boolean; saved: Record<string, number> | null; trims: Record<string, number>; waiting?: number[] };
    const faders = (from: number, input?: number) => surfaceEvents.slice(from).filter((e): e is Extract<DliveEvent, { type: "fader" }> => e.type === "fader" && e.channel.kind === "input" && (input === undefined || e.channel.number === input));
    const at = (from: number, f: (e: DliveEvent) => boolean) => { const i = surfaceEvents.slice(from).findIndex(f); return i < 0 ? -1 : from + i; };
    const set = async (mic: number, db: number) => { await api("level", { who: mic, db }); };
    await api("scene.activate", { scene: "demo_4" });
    await set(1, 5); await set(3, -2); await set(4, -5);
    const s7 = await api("scene.saveLevels", { scene: "demo_7" });
    ok("save levels for scene 7 (Gabriel on mic 1, Mary on mic 3)", s7.ok && Math.abs(s7.result.saved.Gabriel - 5) < 0.3 && Math.abs(s7.result.saved.Mary + 2) < 0.3 && Math.abs(s7.result.saved.Martha + 5) < 0.3, JSON.stringify(s7.result ?? s7.error));
    await set(1, 2); await set(2, -10);
    const s17 = await api("scene.saveLevels", { scene: "demo_17" });
    await set(1, 0); await set(8, -20);
    const s4 = await api("scene.saveLevels", { scene: "demo_4" });
    ok("… and scenes 17 and 4 (Mary +2 there, 0 here)", s17.ok && s4.ok && Math.abs(s17.result.saved.Mary - 2) < 0.3 && Math.abs(s4.result.saved.Mary) < 0.3 && Math.abs(s4.result.saved.Elizabeth + 20) < 0.3, JSON.stringify([s17.result ?? s17.error, s4.result ?? s4.error]));
    const st4 = (await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any;
    ok("… stored in the show, per character, with the time", st4.show.scenes.find((x: any) => x.id === "demo_4")?.levels?.ch_mary !== undefined && st4.show.scenes.find((x: any) => x.id === "demo_4")?.levelsAt > 0);
    // Mary pulled down 3 dB on the desk surface during scene 4
    surface.write(Uint8Array.from(dliveFader(11, { kind: "input", number: 77 }, dbToLevel(-3))));
    ok("… Mary pulled down 3 dB on the desk surface", await until(async () => (await faderOf(77)) === dbToLevel(-3)));
    let mark = surfaceEvents.length;
    osc(SOUND_OSC.sceneActivate, "demo_17");
    await until(async () => ((await status()) as any).activeScene?.id === "demo_17");
    const l17 = await lv();
    ok("scene 17 live: Mary's trim is −3 dB", Math.abs((l17.trims.Mary ?? 0) + 3) < 0.3, JSON.stringify(l17));
    const want17 = dbToLevel(s17.result.saved.Mary + (l17.trims.Mary ?? 0));
    ok("… her fader goes to saved + trim (+2 − 3 = −1 dB) on the desk", await until(() => faders(mark, 77).at(-1)?.level === want17), JSON.stringify(faders(mark).map((e) => [e.channel.number, e.level])));
    ok("… Joseph (no trim) at his saved −10 dB, Elizabeth (not in 17) untouched", (await faderOf(78)) === dbToLevel(s17.result.saved.Joseph) && !faders(mark, 84).length);
    mark = surfaceEvents.length;
    osc(SOUND_OSC.sceneActivate, "demo_7");
    await until(async () => ((await status()) as any).activeScene?.id === "demo_7");
    ok("scene 7 live: Mary's level follows her onto mic 3 (−2 − 3 = −5 dB on In 79)", await until(() => faders(mark, 79).at(-1)?.level === dbToLevel(s7.result.saved.Mary + (l17.trims.Mary ?? 0))), JSON.stringify(faders(mark).map((e) => [e.channel.number, e.level])));
    ok("… Gabriel (muted in Q1) gets +5 dB on mic 1", await until(() => faders(mark, 77).at(-1)?.level === dbToLevel(s7.result.saved.Gabriel)));
    const muteAt = at(mark, (e) => e.type === "mute" && e.channel.kind === "input" && e.channel.number === 77 && e.muted);
    const raiseAt = at(mark, (e) => e.type === "fader" && e.channel.kind === "input" && e.channel.number === 77);
    ok("… mic 1 (Mary live in 17) is muted before its fader goes up", muteAt >= 0 && raiseAt > muteAt, `mute at ${muteAt}, fader at ${raiseAt}`);
    const lvl79 = at(mark, (e) => e.type === "fader" && e.channel.kind === "input" && e.channel.number === 79);
    const open79 = at(mark, (e) => e.type === "mute" && e.channel.kind === "input" && e.channel.number === 79 && !e.muted);
    ok("… Mary's mic 3 opens only after its level is set", lvl79 >= 0 && open79 > lvl79, `fader at ${lvl79}, unmute at ${open79}`);
    // a ride within the scene, then later cues: the faders stay where the operator put them
    await set(3, -8);
    await sleep(200);
    mark = surfaceEvents.length;
    for (const q of [2, 3, 4]) {
      osc(SOUND_OSC.cueGo, "demo_7", q);
      await until(async () => (await status()).cue?.n === q);
    }
    await sleep(300);
    ok("cues within scene 7 move no fader (Mary stays where she was ridden)", !faders(mark).length && (await faderOf(79)) === dbToLevel(-8), JSON.stringify(faders(mark).map((e) => [e.channel.number, e.level])));
    // the setting off: nothing recalled, and no trims from the scene left
    await api("settings.levels", { recall: false });
    mark = surfaceEvents.length;
    osc(SOUND_OSC.sceneActivate, "demo_17");
    await until(async () => ((await status()) as any).activeScene?.id === "demo_17");
    await sleep(300);
    const off = await lv();
    ok("recall off: scene 17 goes live with no fader moved, trims kept as they were", !faders(mark).length && !off.recall && Math.abs((off.trims.Mary ?? 0) + 3) < 0.3, JSON.stringify({ moved: faders(mark).map((e) => [e.channel.number, e.level]), off }));
    await api("settings.levels", { recall: true });
    const cl = await api("trims.clear", { character: "Mary" });
    ok("clear Mary's trim", cl.ok && cl.result.cleared.includes("Mary") && !(await lv()).trims.Mary, JSON.stringify(cl.result ?? cl.error));
    // the desk away while a scene goes live: its levels wait and go out when it is back
    await api("scene.end");
    surface.write(Uint8Array.from([0xf0, 0x7d, 0x41, 0x57, 3, 0xf7]));
    await until(async () => (await status()).desk.status !== "connected", 3000);
    await api("scene.activate", { scene: "demo_4" });
    const w = await lv();
    ok("desk away: scene 4's levels wait for it (mic 1)", !!w.waiting?.includes(1), JSON.stringify(w));
    ok("… and go out when it is back (Mary at her saved 0 dB, live)", (await until(async () => (await status()).desk.status === "connected", 15000)) && (await until(async () => !(await lv()).waiting, 3000)));
    connectSurface();
    await api("desk.refresh");
    await sleep(500);
    ok("… the desk has them", (await faderOf(77)) === dbToLevel(s4.result.saved.Mary) && (await micLive(1)) === true, `fader ${await faderOf(77)}`);
    // leave the show as it was for what follows
    await api("scene.end");
    for (const sc of ["demo_4", "demo_7", "demo_17"]) await api("scene.clearLevels", { scene: sc });
    await api("trims.clear");
    osc(SOUND_OSC.panic);
    await until(async () => (await status()).mics.every((m) => m.live === false));
  }

  // ---- Dante input (test signal): signal per mic, a pack switched off
  ok("Dante test input running", await until(async () => ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).runtime.audio.status === "running", 4000));
  ok("… every mic has signal", await until(async () => (await signal(1)) === true && (await signal(12)) === true, 3000));
  await api("audio.testSignal", { channel: 8, on: false });
  ok("a pack switched off shows no signal within 3 s (mic 8)", await until(async () => (await signal(8)) === false, 3500));
  ok("… and goes to the backstage page", await new Promise<boolean>((r) => {
    const w = new WebSocket(`ws://127.0.0.1:${HTTP}/ws?role=backstage`);
    w.on("message", (m) => {
      const v = JSON.parse(String(m));
      if (v.t === "backstage") r(v.view.signal?.["8"] === false);
      w.close();
    });
    w.on("error", () => r(false));
  }));
  await api("audio.testSignal", { channel: 8, on: true });
  ok("… and back on", await until(async () => (await signal(8)) === true, 2000));
  // The Dante feed follows the desk's mutes: only live mics are judged; a muted one is unknown, not "no signal".
  await api("settings.audio", { feedFollowsMutes: true });
  await api("audio.testSignal", { channel: 8, on: false });
  ok("feed follows the mutes: a muted mic with its pack off shows no warning", await until(async () => (await signal(8)) === undefined, 3500) && (await micLive(8)) === false);
  await api("mic", { who: "8", live: true });
  ok("… unmuted, the dead pack shows no signal straight away", await until(async () => (await signal(8)) === false, 3500));
  await api("mic", { who: "8", live: false });
  await api("audio.testSignal", { channel: 8, on: true });
  await api("settings.audio", { feedFollowsMutes: false });
  ok("… setting off again: every mic is judged", await until(async () => (await signal(8)) === true && (await signal(1)) === true, 3500));

  // ---- the recorder: Mary is on mic 1 in scene 4 and (since the backstage swap) mic 3 in scene 7
  osc(SOUND_OSC.panic);
  await until(async () => (await status()).mics.every((m) => m.live === false));
  const r0 = await api("rec.start", { name: "Check" });
  ok("record", r0.ok && r0.result.audio === true, JSON.stringify(r0.error ?? ""));
  await sleep(500);
  osc(SOUND_OSC.sceneActivate, "demo_4");
  await until(async () => (await micLive(8)) === true);
  await sleep(1200);
  osc(SOUND_OSC.sceneActivate, "demo_7");
  await until(async () => (await micLive(3)) === true && (await micLive(8)) === false);
  await sleep(1200);
  osc(SOUND_OSC.cueGo, "demo_7", 2);
  await until(async () => (await micLive(1)) === true);
  const rs = (await api("rec.status")).result;
  ok("… writing Mary and Gabriel now", ["Mary", "Gabriel"].every((n) => rs.writingNow.some((w: any) => w.track === n)) && rs.lastWriteSecondsAgo !== null && rs.lastWriteSecondsAgo < 1, JSON.stringify(rs.writingNow));
  await sleep(1000);
  await api("rec.mark", { label: "check mark" });
  osc(SOUND_OSC.sceneEnd);
  await sleep(600);
  const stop = await api("rec.stop");
  ok("stop", stop.ok && stop.result.segments >= 5, JSON.stringify(stop.result ?? stop.error));
  const ses = (await api("rec.session", { session: r0.result.id })).result as { rate: number; length: number; segments: { track: string; mic: number; start: number; length: number; open: boolean }[]; scenes: { scene: string; start: number; end: number }[]; markers: { kind: string; at: number; label: string }[]; state: string };
  const R = ses.rate;
  ok("… session saved as stopped, nothing left open", ses.state === "stopped" && ses.segments.every((g) => !g.open && g.length > 0));
  ok("… Mary's track follows her from mic 1 to mic 3", [1, 3].every((m) => ses.segments.some((g) => g.track === "char:ch_mary" && g.mic === m)));
  ok("… Gabriel's track comes from mic 1 in scene 7", ses.segments.some((g) => g.track === "char:ch_gabriel" && g.mic === 1));
  ok("… nobody muted was written (no Joseph, no Innkeeper)", !ses.segments.some((g) => g.track === "char:ch_joseph" || g.track === "char:ch_innkeeper" || g.track.startsWith("mic:")));
  const s4 = ses.scenes.find((x) => x.scene === "demo_4")!;
  const s7 = ses.scenes.find((x) => x.scene === "demo_7")!;
  const q2 = ses.markers.find((m) => m.kind === "cue" && m.label.startsWith("7 Q2"))!;
  ok("… scenes and cues on the timeline", !!s4 && !!s7 && !!q2 && ses.markers.some((m) => m.kind === "mark"));
  const ex = await api("rec.export", { session: r0.result.id, scope: "show" });
  const ex7 = await api("rec.export", { session: r0.result.id, scope: "demo_7" });
  ok("export the full show and scene 7", ex.ok && ex7.ok, ex.error ?? ex7.error);
  ok("… finished", await until(async () => {
    const st = (await api("rec.status")).result;
    return st.exports.filter((e: any) => e.session === r0.result.id).every((e: any) => e.state === "done") && st.exports.length >= 2;
  }, 8000));
  const full = join(recDir, r0.result.id, "Export", "Full show");
  const files = ["Mary", "Gabriel", "Martha", "Elizabeth"].map((n) => exported(full, n));
  ok("… one file per person who was live", files.every((f) => existsSync(f)) && readdirSync(full).filter((f) => f.endsWith(".wav")).length === 4, readdirSync(full).join(", "));
  const len = ses.length / R;
  const lens = await Promise.all(files.filter(existsSync).map(wavSeconds));
  ok("… every file as long as the recording", lens.every((l) => Math.abs(l - len) < 0.001), `${lens.map((l) => l.toFixed(3)).join(", ")} vs ${len.toFixed(3)}`);
  const t = (f: number) => f / R;
  const [mary, gabriel, martha, eliz] = files;
  if (files.every((f) => existsSync(f))) {
    ok("… Mary has sound in scene 4 and in scene 7", (await wavSound(mary, t(s4.start) + 0.3, t(s7.start) - 0.1, true)) && (await wavSound(mary, t(s7.start) + 0.3, t(s7.end) - 0.1, true)));
    ok("… Gabriel silent until his cue, then sound", !(await wavSound(gabriel, 0, t(q2.at) - 0.35)) && (await wavSound(gabriel, t(q2.at) + 0.2, t(s7.end) - 0.1, true)));
    ok("… Martha silent after she was muted in Q2", (await wavSound(martha, t(s4.start) + 0.3, t(q2.at) - 0.1, true)) && !(await wavSound(martha, t(q2.at) + 0.45, len)));
    ok("… Elizabeth only in scene 4", (await wavSound(eliz, t(s4.start) + 0.3, t(s7.start) - 0.1, true)) && !(await wavSound(eliz, t(s7.start) + 0.45, len)) && !(await wavSound(eliz, 0, t(s4.start) - 0.35)));
  }
  const sc7 = join(recDir, r0.result.id, "Export", "Scene 7 - Gabriel at the Well");
  ok("… scene 7 on its own, as long as the scene", existsSync(exported(sc7, "Mary")) && Math.abs((await wavSeconds(exported(sc7, "Mary"))) - t(s7.end - s7.start)) < 0.001 && !existsSync(exported(sc7, "Elizabeth")));
  ok("… with markers for the editor", readFileSync(join(full, "markers.csv"), "utf8").includes("check mark"));

  // ---- import from a LiveStage show file (merge keeps cues)
  const show = {
    name: "Test show",
    groups: [{ id: "g1", name: "Prologue" }],
    scenes: [
      { id: "scene_a", name: "Prologue 1", groupId: "g1" },
      { id: "scene_b", name: "Prologue 2", groupId: "g1" },
      { id: "scene_c", name: "Scene 1" },
    ],
  };
  const imp = await api("import.livestage", { from: "json", json: JSON.stringify(show) });
  ok("import a LiveStage show file", imp.ok && imp.result.added.join() === "1.1,1.2,2", JSON.stringify(imp.result ?? imp.error));
  await api("scene.cast", { scene: "scene_c", cast: ["ch_mary"] });
  await api("cue.add", { scene: "scene_c", label: "Hello" });
  show.scenes = [show.scenes[2], { id: "scene_d", name: "Scene 2" }] as typeof show.scenes;
  const re = await api("import.livestage", { from: "json", json: JSON.stringify(show) });
  ok("re-import merges (1 new, 2 gone, cues kept)", re.ok && re.result.added.length === 1 && re.result.removed.length === 2, JSON.stringify(re.result ?? re.error));
  const list = (await api("scenes.list")).result as { id: string; code: string; cues: string[]; removed?: boolean }[];
  ok("… scene_c kept its cue and is now scene 1", list.find((s) => s.id === "scene_c")?.cues[0] === "Q1 Hello" && list.find((s) => s.id === "scene_c")?.code === "1");
  const local = join(homedir(), "Library", "Application Support", "org.salvation.livestudio", "project.json");
  if (existsSync(local)) {
    const real = await api("import.livestage", { from: "json", json: readFileSync(local, "utf8"), dryRun: true });
    ok("dry run against this computer's LiveStage show", real.ok, real.ok ? `${real.result.added.length} scenes would be added` : real.error);
  }

  // ---- Test connection (desk.test): a plain TCP open/close, nothing sent
  const t1 = await api("desk.test", {});
  ok("desk.test: the pretend desk is reachable, with ms and this computer's addresses", t1.ok && t1.result.reachable === true && typeof t1.result.ms === "number" && t1.result.host === "127.0.0.1" && Array.isArray(t1.result.addresses), JSON.stringify(t1.result ?? t1.error));
  const probeBytes: number[] = [];
  const probe = createServer((c) => c.on("data", (d) => probeBytes.push(d.length)));
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const probePort = (probe.address() as AddressInfo).port;
  const t2 = await api("desk.test", { host: "127.0.0.1", port: probePort });
  await sleep(200);
  ok("… sends no bytes at all", t2.ok && t2.result.reachable === true && probeBytes.length === 0, JSON.stringify({ result: t2.result?.message, bytes: probeBytes }));
  await new Promise((r) => probe.close(r));
  const t3 = await api("desk.test", { host: "127.0.0.1", port: probePort });
  ok("… a closed port: not reachable (refused)", t3.ok && t3.result.reachable === false && t3.result.reason === "refused", JSON.stringify(t3.result ?? t3.error));

  // ---- desk channel names after the cast (Settings.deskNames): saved first, follow mic changes, put back
  const sawName = (input: number, name: string) => surfaceEvents.some((e) => e.type === "name" && e.channel.kind === "input" && e.channel.number === input && e.name === name);
  const namesFile = join(data, "desk-names.json");
  const deskNamesState = async () => ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).runtime.deskNames as { saved: number; host: string | null };
  await api("scene.activate", { scene: "scene_c" });
  await sleep(200);
  ok("desk names: off by default, nothing renamed", !sawName(77, "Mary") && !existsSync(namesFile));
  const dn = await api("settings.deskNames", { on: true });
  ok("… on: Mary's mic channel (In 77) is named Mary on the desk", dn.ok && (await until(() => sawName(77, "Mary"))), JSON.stringify(dn));
  const stash = existsSync(namesFile) ? JSON.parse(readFileSync(namesFile, "utf8")) : null;
  ok("… the desk's own name was saved first (desk-names.json), and only for the renamed channel", stash?.host === "127.0.0.1" && JSON.stringify(stash.names) === JSON.stringify({ "77": "Drama1" }) && (await deskNamesState()).saved === 1, JSON.stringify(stash));
  ok("… mics nobody in the scene wears keep the desk's names", !surfaceEvents.some((e) => e.type === "name" && e.channel.kind === "input" && e.channel.number !== 77 && e.channel.number !== 79));
  const mv = await api("assign", { scene: "scene_c", character: "ch_mary", mic: 3 });
  ok("… Mary moves to mic 3 live: In 79 becomes Mary, In 77 gets its own name back", mv.ok && (await until(() => sawName(79, "Mary") && sawName(77, "Drama1"))), JSON.stringify(mv.error ?? ""));
  const stash2 = JSON.parse(readFileSync(namesFile, "utf8"));
  ok("… both channels' own names are kept", stash2.names["77"] === "Drama1" && stash2.names["79"] === "Drama3", JSON.stringify(stash2));
  surfaceEvents.length = 0;
  const restoreRes = await api("desk.restoreNames");
  ok("… restore: the desk gets its own names back, the saved file goes and renaming stops", restoreRes.ok && restoreRes.result.restored === 2 && (await until(() => sawName(79, "Drama3") && sawName(77, "Drama1"))) && !existsSync(namesFile) && (await deskNamesState()).saved === 0 && ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).settings.deskNames === false, JSON.stringify(restoreRes));
  await api("assign", { scene: "scene_c", character: "ch_mary", mic: 1 });
  await sleep(200);
  ok("… after restore a mic change renames nothing", !surfaceEvents.some((e) => e.type === "name" && e.channel.kind === "input" && (e.name === "Mary")));
  await api("scene.end");

  // ---- show presets (saved versions of the show) and the mic chart's edit mode (scene.leave from backstage)
  const stateNow = async () => (await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any;
  await api("scene.cast", { scene: "scene_c", cast: ["ch_mary", "ch_joseph"] });
  const sp1 = await api("showpreset.save", { name: "Before rehearsal" });
  ok("show presets: save the show as it is now", sp1.ok && /^sp_/.test(sp1.result.id) && sp1.result.name === "Before rehearsal", JSON.stringify(sp1));
  const spl = await api("showpreset.list");
  ok("… listed with its name and size", spl.ok && spl.result.length === 1 && spl.result[0].id === sp1.result.id && spl.result[0].scenes > 0, JSON.stringify(spl.result));
  const big = (await stateNow()).show.scenes.find((x: any) => x.id === "scene_c") as { id: string; cast: string[] };
  const [keep, out] = big.cast;
  const castBefore = [...big.cast];
  const lb = new WebSocket(`ws://127.0.0.1:${HTTP}/ws?role=backstage`);
  const lbMsgs: any[] = [];
  lb.on("message", (m) => lbMsgs.push(JSON.parse(String(m))));
  await new Promise((r) => lb.once("open", r));
  lb.send(JSON.stringify({ t: "cmd", id: 1, cmd: "scene.leave", args: { scene: big.id, character: out } }));
  ok("mic chart edit (backstage role): take someone out of a scene", await until(() => lbMsgs.some((m) => m.t === "res" && m.id === 1 && m.ok)) && (await stateNow()).show.scenes.find((x: any) => x.id === big.id).cast.join() === castBefore.filter((x) => x !== out).join());
  await api("scene.activate", { scene: big.id });
  lb.send(JSON.stringify({ t: "cmd", id: 2, cmd: "scene.leave", args: { scene: big.id, character: keep } }));
  ok("… refused while that scene is live", await until(() => lbMsgs.some((m) => m.t === "res" && m.id === 2 && !m.ok && /live/.test(m.error))) && (await stateNow()).show.scenes.find((x: any) => x.id === big.id).cast.includes(keep));
  const spLive = await api("showpreset.recall", { id: sp1.result.id });
  ok("… a show preset is not recalled while a scene is live", !spLive.ok && /live/.test(spLive.error ?? ""), JSON.stringify(spLive));
  await api("scene.end");
  lb.close();
  await api("show.rename", { name: "Changed after the preset" });
  const spr = await api("showpreset.recall", { id: sp1.result.id });
  const spAfter = await stateNow();
  ok("… recall puts the show back as saved (cast and name), keeping a backup", spr.ok && !!spr.result.backup && existsSync(spr.result.backup) && spAfter.show.scenes.find((x: any) => x.id === big.id).cast.join() === castBefore.join() && spAfter.show.name !== "Changed after the preset", JSON.stringify(spr));
  ok("… unknown or odd ids are refused", !(await api("showpreset.recall", { id: "sp_nope" })).ok && !(await api("showpreset.recall", { id: "../settings" })).ok);
  const spd = await api("showpreset.remove", { id: sp1.result.id });
  ok("… delete a preset", spd.ok && (await api("showpreset.list")).result.length === 0);
  await api("scene.cast", { scene: "scene_c", cast: ["ch_mary"] });

  // ---- backstage notes (/backstageNote): a note per scene from the backstage role, in the feed for every scene
  const nb = new WebSocket(`ws://127.0.0.1:${HTTP}/ws?role=backstage`);
  const nbMsgs: any[] = [];
  nb.on("message", (m) => nbMsgs.push(JSON.parse(String(m))));
  await new Promise((r) => nb.once("open", r));
  const lineupOf = () => [...nbMsgs].reverse().find((m) => m.t === "backstage")?.view.lineup as { id: string; note: string }[] | undefined;
  ok("backstage notes: the feed lists every scene, cast or not (scene_d has none)", await until(() => !!lineupOf()?.some((x) => x.id === "scene_d") && lineupOf()!.every((x) => x.note === "")));
  nb.send(JSON.stringify({ t: "cmd", id: 1, cmd: "scene.note", args: { scene: "scene_d", text: "Collect Mary's pack\r\nNew batteries " } }));
  ok("… the notes page writes a note (backstage role), every page sees it", await until(() => nbMsgs.some((m) => m.t === "res" && m.id === 1 && m.ok) && lineupOf()?.find((x) => x.id === "scene_d")?.note === "Collect Mary's pack\nNew batteries"));
  ok("… kept in the show and in scenes.list", (await stateNow()).show.scenes.find((x: any) => x.id === "scene_d").note === "Collect Mary's pack\nNew batteries" && (await api("scenes.list")).result.find((x: any) => x.id === "scene_d").note === "Collect Mary's pack\nNew batteries");
  const longNote = await api("scene.note", { scene: "scene_c", text: "x".repeat(5000) });
  ok("… a long note is cut at 4000 characters", longNote.ok && (await stateNow()).show.scenes.find((x: any) => x.id === "scene_c").note.length === 4000);
  nb.send(JSON.stringify({ t: "cmd", id: 2, cmd: "scene.note", args: { scene: "scene_c", text: "  " } }));
  ok("… an empty note clears it", await until(() => nbMsgs.some((m) => m.t === "res" && m.id === 2 && m.ok)) && !("note" in (await stateNow()).show.scenes.find((x: any) => x.id === "scene_c")));
  nb.close();
  const notesPage = await Promise.all(["/backstageNote", "/backstagenote", "/backstage-notes/"].map((u) => fetch(`http://127.0.0.1:${HTTP}${u}`).then((r) => r.status)));
  ok("… the page is served at /backstageNote (any case)", notesPage.every((st) => st === 200 || st === 503), notesPage.join());
  ok("… and its link is on the operator screen", ((await stateNow()).links.notes as string).endsWith("/backstageNote"));

  // ---- show files: export the whole show (with a photo) and open it again
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  await fetch(`http://127.0.0.1:${HTTP}/api/photo/ch_mary`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: png, thumb: png }) });

  // ---- cast photos from a phone (/photos): its own key, only photos, retake replaces the file
  const cp = `http://127.0.0.1:${HTTP}/api/castphotos`;
  const photoKey = () => (JSON.parse(readFileSync(join(data, "settings.json"), "utf8")) as { photos?: { key?: string } }).photos?.key ?? "";
  const k1 = photoKey();
  const cpGet = (key?: string, origin?: string) => fetch(cp, { headers: { ...(key !== undefined ? { "X-Photo-Key": key } : {}), ...(origin ? { Origin: origin } : {}) } });
  const cpPost = (id: string, key: string) => fetch(`${cp}/${id}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Photo-Key": key }, body: JSON.stringify({ data: png, thumb: png }) }).then((r) => r.json() as Promise<{ ok: boolean; photo?: string; error?: string }>);
  const maryPhoto = async () => ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).show.characters.find((c: any) => c.id === "ch_mary")?.photo as string | null;
  ok("cast photos: the service made a key on first start, and screens only see •", k1.length >= 20 && ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).settings.photos.key === "•");
  ok("… refused without the key, or with a wrong one", (await cpGet()).status === 403 && (await cpGet("nope")).status === 403);
  ok("… refused from another web page, even with the key", (await cpGet(k1, "http://evil.example")).status === 403);
  const cl = (await (await cpGet(k1)).json()) as { ok: boolean; characters?: { id: string; name: string; mic: number | null; actor: string }[] };
  ok("… with the key: the cast with mics", cl.ok && !!cl.characters?.some((c) => c.id === "ch_mary" && typeof c.mic === "number"), JSON.stringify(cl).slice(0, 200));
  const maryBefore = await maryPhoto();
  const up1 = await cpPost("ch_mary", k1);
  ok("… upload via the photo role sets the photo (the old file goes)", up1.ok && (await maryPhoto()) === up1.photo && existsSync(join(data, "photos", up1.photo!)) && !!maryBefore && !existsSync(join(data, "photos", maryBefore)), JSON.stringify(up1));
  await sleep(5);
  const up2 = await cpPost("ch_mary", k1);
  ok("… retake replaces: new file in, old file deleted", up2.ok && up2.photo !== up1.photo && (await maryPhoto()) === up2.photo && existsSync(join(data, "photos", up2.photo!)) && !existsSync(join(data, "photos", up1.photo!)), JSON.stringify(up2));
  const upNo = await fetch(`${cp}/ch_mary`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: png, thumb: png }) });
  ok("… an upload without the key is refused and changes nothing", upNo.status === 403 && (await maryPhoto()) === up2.photo);
  ok("… an unknown character: 404", (await fetch(`${cp}/ch_nobody`, { method: "POST", headers: { "Content-Type": "application/json", "X-Photo-Key": k1 }, body: JSON.stringify({ data: png }) })).status === 404);
  await api("settings.photos", { enabled: false });
  ok("… switched off: refused even with the key, and no link on the operator screen", (await cpGet(k1)).status === 403 && ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).links.photos === null);
  await api("settings.photos", { enabled: true, newKey: true });
  await until(() => photoKey() !== k1); // settings.json is written just after the command
  const k2 = photoKey();
  const lk = ((await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any).links.photos as string;
  ok("… a new link: the old key is refused, the new one (in the QR link) works", k2 !== k1 && (await cpGet(k1)).status === 403 && (await cpGet(k2)).ok && lk.endsWith(`/photos#k=${k2}`), lk);
  const pg = await fetch(`http://127.0.0.1:${HTTP}/photos`);
  ok("… the page is served at /photos", pg.status === 200 || pg.status === 503, String(pg.status));
  const shows = join(data, "shows");
  const sx = await api("show.export", { folder: shows });
  const sfile = sx.ok ? JSON.parse(readFileSync(sx.result.path, "utf8")) : null;
  ok("export the show file", sx.ok && sfile?.format === "stagemics.show" && sfile.show.scenes.length === sx.result.scenes && Object.keys(sfile.photos).length === 1 && sfile.desk?.port === DESK_PORT, JSON.stringify(sx.error ?? sx.result));
  const scenesBefore = (await api("scenes.list")).result.length;
  await api("show.rename", { name: "Changed after export" });
  await api("scene.add", { name: "Extra scene" });
  const dry = await api("show.import", { path: sx.result.path, dryRun: true });
  ok("… a dry run says what is in it", dry.ok && dry.result.dryRun && dry.result.characters === sfile.show.characters.length && dry.result.photos === 1, JSON.stringify(dry.result ?? dry.error));
  await api("scene.activate", { scene: "scene_c" });
  const refused = await api("show.import", { path: sx.result.path });
  ok("… refused while a scene is live", !refused.ok && /End the live scene/.test(refused.error ?? ""));
  await api("scene.end");
  const opened = await fetch(`http://127.0.0.1:${HTTP}/api/show/import`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ json: readFileSync(sx.result.path, "utf8") }) }).then((r) => r.json()) as { ok: boolean; result?: { backup: string }; error?: string };
  const st2 = (await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any;
  const maryC = st2.show.characters.find((c: any) => c.id === "ch_mary");
  ok("… opened again: the show as exported (name, scenes, Mary's photo), the old one backed up", opened.ok && st2.show.name === sfile.show.name && (await api("scenes.list")).result.length === scenesBefore && !!maryC?.photo && existsSync(join(data, "photos", maryC.photo)) && existsSync(opened.result!.backup), JSON.stringify(opened.error ?? ""));
  ok("… the desk link was not touched", (await status()).desk.status === "connected" && st2.settings.desk.mode === "desk");
  const lsFile = await api("show.import", { json: JSON.stringify({ scenes: [{ id: "x", name: "y" }] }) });
  ok("… a LiveStage file is pointed to the LiveStage import", !lsFile.ok && /LiveStage/.test(lsFile.error ?? ""));

  // ---- Shader's video recorder gets every scene start and end
  fake = new FakeShader({ key: "check-key" });
  await fake.listen(SHADER);
  const take1 = fake.startTake("Check take");
  const evs = (type?: string) => fake!.events.map((e) => e.body as any).filter((b) => !type || b.type === type);
  const shader = async () => (await api("shader.status")).result;
  await api("settings.shader", { enabled: true, host: "127.0.0.1", port: SHADER, key: "wrong" });
  ok("Shader: a wrong pairing key is shown", await until(async () => /pairing key/.test((await shader()).error ?? ""), 4000));
  await api("settings.shader", { key: "check-key" });
  ok("… right key: connected, recording, clock measured", await until(async () => {
    const s = await shader();
    return s.state === "connected" && s.recording === true && s.take?.name === "Check take" && !!s.clock;
  }, 4000));
  const t0 = Date.now();
  await api("scene.activate", { scene: "scene_c" });
  ok("… scene start arrives", await until(() => evs("scene.enter").length === 1));
  const e1 = evs("scene.enter")[0];
  ok("… with the scene, cue, cast, take and the time it happened", e1?.scene?.id === "scene_c" && e1.cue?.label === "Hello" && e1.cast?.some((c: any) => c.name === "Mary" && c.mic === 1) && e1.recordingSessionId === take1 && Math.abs(Number(e1.time.utc) - t0) < 1000 && e1.alreadyLive === false, JSON.stringify(e1));
  const at1 = BigInt(e1.time.utc) * 1_000_000n + BigInt(e1.time.clock?.offsetTicks ?? 0);
  const want1 = fake.ticks() - BigInt(Date.now() - Number(e1.time.utc)) * 1_000_000n;
  ok("… its clock offset puts it on Shader's clock (within 20 ms)", !!e1.time.clock && (at1 > want1 ? at1 - want1 : want1 - at1) < 20_000_000n, `${Number(at1 - want1) / 1e6} ms off`);
  await api("cue.add", { scene: "scene_d", label: "Start" });
  await api("scene.activate", { scene: "scene_d" });
  ok("… switching scenes: the exit, then the next scene's start, same time", await until(() => evs().length === 3) && evs()[1].type === "scene.exit" && evs()[1].reason === "next-scene" && evs()[1].enterEventId === e1.eventId && evs()[2].type === "scene.enter" && evs()[2].scene.id === "scene_d" && Number(evs()[1].sequence) < Number(evs()[2].sequence) && evs()[1].time.utc === evs()[2].time.utc);
  await fake.close();
  const tEnd = Date.now();
  await api("scene.end");
  ok("… Shader away: shown, and the scene end waits on disk", await until(async () => {
    const s = await shader();
    return s.state === "error" && s.pending === 1;
  }, 4000));
  await sleep(1500);
  fake.loseAcks = 1;
  await fake.listen(SHADER);
  ok("… Shader back: delivered once (its lost answer retried as a duplicate) with the time it happened", await until(async () => (await shader()).pending === 0 && evs("scene.exit").length === 2, 6000) && Math.abs(Number(evs("scene.exit")[1].time.utc) - tEnd) < 500 && evs("scene.exit")[1].reason === "ended" && (await shader()).recent[0].state === "duplicate");
  fake.stopTake();
  await until(async () => (await shader()).recording === false, 4000);
  await api("scene.activate", { scene: "scene_c" });
  ok("… Shader not recording: nothing sent, shown as skipped", await until(async () => (await shader()).recent[0]?.state === "skipped") && evs().length === 4);
  await sleep(300);
  const take2 = fake.startTake("Second take");
  ok("… a take started mid-scene gets that scene with its real, earlier start", await until(() => evs().some((e) => e.recordingSessionId === take2 && e.type === "scene.enter" && e.alreadyLive === true && e.scene.id === "scene_c" && Number(e.time.utc) < fake!.take!.startedUtc), 4000), JSON.stringify({ take: fake.take, events: evs().slice(3).map((e) => [e.type, e.scene?.id, e.recordingSessionId, e.alreadyLive, e.time.utc]), link: (await shader()).recent.slice(0, 3) }));
  const mk = await api("shader.mark", { label: "check video mark" });
  ok("… an operator marker", mk.ok && (await until(() => evs("marker").some((e) => e.label === "check video mark" && e.recordingSessionId === take2))));

  // ---- MCP
  const client = new Client({ name: "sound-check", version: "1.0.0" });
  const env = Object.fromEntries(Object.entries({ ...process.env, SOUND_HTTP_PORT: String(HTTP) }).filter((e): e is [string, string] => typeof e[1] === "string"));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(here, "mcp.ts")], env, stderr: "ignore" }));
  const { tools } = await client.listTools();
  ok("MCP tools", ["status", "list_scenes", "activate_scene", "cue_go", "next_cue", "end_scene", "mic", "fx", "panic", "recorder_status", "start_recording", "stop_recording", "export_recording", "video_recorder_status", "mark_video", "export_show", "import_show"].every((n) => tools.some((t) => t.name === n)), tools.map((t) => t.name).join(", "));
  ok("MCP marks stop_recording destructive, recorder_status read-only", !!tools.find((t) => t.name === "stop_recording")?.annotations?.destructiveHint && !!tools.find((t) => t.name === "recorder_status")?.annotations?.readOnlyHint);
  ok("MCP: save_scene_levels is not live, clear_trims is", !tools.find((t) => t.name === "save_scene_levels")?.annotations?.openWorldHint && !!tools.find((t) => t.name === "clear_trims")?.annotations?.openWorldHint);
  ok("MCP marks panic destructive and live", !!tools.find((t) => t.name === "panic")?.annotations?.destructiveHint && !!tools.find((t) => t.name === "panic")?.annotations?.openWorldHint);
  ok("MCP has unmute_scene, marked live", !!tools.find((t) => t.name === "unmute_scene")?.annotations?.openWorldHint);
  const st = (await client.callTool({ name: "status", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
  ok("MCP status", !st.isError && JSON.parse(st.content[0].text).desk.status === "connected");
  const dt = (await client.callTool({ name: "test_desk_connection", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
  ok("MCP test_desk_connection (read-only): the desk is reachable", !dt.isError && !!tools.find((t) => t.name === "test_desk_connection")?.annotations?.readOnlyHint && JSON.parse(dt.content[0].text).reachable === true);
  const mic = (await client.callTool({ name: "mic", arguments: { who: "Mary", live: false } })) as { isError?: boolean };
  ok("MCP mic Mary muted", !mic.isError && (await micLive(1)) === false);
  await client.close();
  // The app's own MCP endpoint (what Settings → Connect an agent hands out): the same tools, nothing installed.
  const web = new Client({ name: "sound-check-http", version: "1.0.0" });
  await web.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${HTTP}/mcp`)));
  const webTools = (await web.listTools()).tools;
  ok("MCP over HTTP at /mcp: the same tools", webTools.length === tools.length && webTools.some((t) => t.name === "status"), `${webTools.length} vs ${tools.length}`);
  const webSt = (await web.callTool({ name: "status", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
  ok("… status works through it", !webSt.isError && JSON.parse(webSt.content[0].text).desk.status === "connected");
  const webBad = (await web.callTool({ name: "activate_scene", arguments: { scene: "no-such-scene" } })) as { isError?: boolean };
  ok("… a refused command comes back as a tool error", webBad.isError === true);
  await web.close();
  const fromPage = await fetch(`http://127.0.0.1:${HTTP}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  ok("… and a web page elsewhere is refused", fromPage.status === 403);

  // ---- the service dies mid-recording (kill -9) and comes back (scene_c is still live from the Shader checks)
  await api("scene.activate", { scene: "scene_c" });
  const enters = evs("scene.enter").length;
  ok("Mary live in scene_c", await until(async () => (await micLive(1)) === true));
  const c0 = await api("rec.start", { name: "Crash" });
  await sleep(1500);
  service.kill("SIGKILL");
  await sleep(300);
  const before = JSON.parse(readFileSync(join(recDir, c0.result.id, "session.json"), "utf8")) as { state: string; segments: { open: boolean }[] };
  ok("killed while recording: a segment was open", before.state === "recording" && before.segments.some((g) => g.open));
  service = startService();
  ok("service back", await answers());
  ok("… the recording carries on by itself", await until(async () => {
    const st = (await api("rec.status")).result;
    return st.recording && st.session?.id === c0.result.id && !!st.resumed;
  }, 5000));
  ok("… and follows the desk again (Mary written)", await until(async () => ((await api("rec.status")).result.writingNow as { track: string }[]).some((w) => w.track === "Mary"), 8000));
  const after = (await api("rec.session", { session: c0.result.id })).result as { rate: number; segments: { file: string; length: number; recovered?: boolean }[] };
  const rec1 = after.segments.find((g) => g.recovered);
  ok("… the cut-off segment was repaired from the disk", !!rec1 && rec1.length > after.rate && (await readWavInfo(join(recDir, c0.result.id, "segments", rec1.file))).frames === rec1.length, JSON.stringify(rec1));
  const c1 = await api("rec.stop");
  ok("… and stops cleanly", c1.ok && c1.result.stopped === c0.result.id);
  ok("… Shader link back after the crash, and scene_c not sent again", await until(async () => (await shader()).state === "connected", 5000) && (await sleep(2500), evs("scene.enter").length === enters));

  // ---- the app is quit while recording (SIGTERM, what the desktop app sends): the recording carries on too
  const q0 = await api("rec.start", { name: "Quit" });
  ok("Mary written again", await until(async () => ((await api("rec.status")).result.writingNow as { track: string }[]).some((w) => w.track === "Mary"), 8000));
  await sleep(800);
  service.kill("SIGTERM");
  await new Promise((r) => service.once("exit", r));
  const left = JSON.parse(readFileSync(join(recDir, q0.result.id, "session.json"), "utf8")) as { state: string; segments: { open: boolean }[] };
  // (Windows has no polite stop: there it is the same as the kill above.)
  ok("quit while recording: its files are finished and it is left to carry on", left.state === "recording" && left.segments.length > 0 && (process.platform === "win32" || left.segments.every((g) => !g.open)), JSON.stringify({ state: left.state, segments: left.segments.length }));
  service = startService();
  ok("service back", await answers());
  ok("… the recording carries on by itself", await until(async () => {
    const st = (await api("rec.status")).result;
    return st.recording && st.session?.id === q0.result.id && !!st.resumed;
  }, 5000));
  const q1 = await api("rec.stop");
  ok("… and Stop ends it", q1.ok && q1.result.stopped === q0.result.id);

  // ---- the mic chart: conflict rules (plain functions)
  {
    const C = (name: string) => ({ name, gender: "male" as const, palette: 0, thumb: "" });
    const show: ChartShow = {
      name: "T", micCount: 12,
      scenes: [
        { id: "s1", code: "1", name: "One", cast: ["A", "B", "G"] },
        { id: "s2", code: "2", name: "Two", cast: ["C", "A", "H"] },
        { id: "s3", code: "3", name: "Song", cast: [] },
        { id: "s4", code: "4", name: "Four", cast: ["D", "E", "H2"] },
        { id: "s5", code: "5", name: "Five", cast: ["F"] },
      ],
      characters: Object.fromEntries(["A", "B", "C", "D", "E", "F", "G", "H", "H2"].map((k) => [k, C(k)])),
    };
    const assign: ChartAssign = { s1: { A: 1, B: 1, G: 3 }, s2: { C: 1, A: 3, H: 4 }, s4: { D: 2, H2: 4 }, s5: { F: 2 } };
    const issues = chartIssues({ show, assign });
    const k = issues.map((i) => (i.kind === "same" ? `same ${i.pack} ${i.sceneId} ${i.chars}` : i.kind === "next" ? `next ${i.pack} ${i.fromScene}>${i.toScene} ${i.from}>${i.to}` : `nopack ${i.sceneId} ${i.char}`));
    ok("chart: two characters on one pack in a scene is flagged", k.includes("same 1 s1 A,B"), k.join(" | "));
    ok("chart: a pack worn by someone else in the very next scene is flagged", k.includes("next 1 s1>s2 A,B>C") && k.includes("next 2 s4>s5 D>F"), k.join(" | "));
    ok("chart: … also when both are in both scenes (G hands pack 3 to A)", k.includes("next 3 s1>s2 G>A"), k.join(" | "));
    ok("chart: a scene in between (s3, nobody speaks) is time to swap", !k.some((x) => x.startsWith("next 4")), k.join(" | "));
    ok("chart: a speaking part with no pack is listed", k.includes("nopack s4 E") && k.length === 5, k.join(" | "));
    const keep = chartIssues({ show, assign: { s1: { A: 5 }, s2: { A: 5, C: 6 } } });
    ok("chart: the same character on the same pack in the next scene is fine", !keep.some((i) => i.kind !== "nopack"), JSON.stringify(keep));
    const t1 = packTimeline({ show, assign }, 1).map((r) => `${r.chars}@${r.scenes}`);
    const t4 = packTimeline({ show, assign }, 4).map((r) => `${r.chars}@${r.scenes}`);
    ok("chart: pack timelines (who wears it, scene by scene)", t1.join(" ") === "A,B@s1 C@s2" && t4.join(" ") === "H@s2 H2@s4", `${t1} / ${t4}`);

    // Pull: per-scene packs (overriding the usual pack where they differ, 0 = none); usual packs stay.
    const sm = migrateShow({
      showId: "sshow_t", name: "T",
      characters: [{ id: "a", name: "Abe", gender: "male", defaultMic: 1 }, { id: "b", name: "Bea", gender: "female", defaultMic: null }, { id: "c", name: "Cy", gender: "male", defaultMic: null }],
      scenes: [{ id: "x", code: "1", name: "X", order: 1, cast: ["a", "b"] }, { id: "y", code: "2", name: "Y", order: 2, cast: ["a", "b"] }, { id: "z", code: "3", name: "Z", order: 3, cast: ["a", "c"] }],
    });
    const plan = planPull(sm, {
      show: { name: "T", micCount: 12, scenes: [{ id: "x", code: "1", name: "X", cast: ["a", "b"] }, { id: "y", code: "2", name: "Y", cast: ["a", "b"] }, { id: "z", code: "3", name: "Z", cast: ["a"] }, { id: "gone", code: "9", name: "Gone", cast: [] }], characters: {} },
      assign: { x: { a: 2, b: 1 }, y: { a: 1 }, z: {} },
      actors: { a: "Segun", b: "Sister Miata" },
    });
    ok("pull plan: per-scene packs where they differ from the usual one, 0 for none; usual packs untouched", JSON.stringify(plan.apply.sceneMics) === JSON.stringify({ x: { a: 2, b: 1 }, y: {}, z: { a: 0 } }), JSON.stringify(plan.apply.sceneMics));
    ok("pull plan: lists the changes a performer notices", plan.changes.map((c) => `${c.code}${c.name}${c.from}>${c.to}`).join(" ") === "1Abe1>2 1Beanull>1 3Abe1>null", plan.changes.map((c) => `${c.code}${c.name}${c.from}>${c.to}`).join(" "));
    ok("pull plan: actor names from the chart", plan.actors.map((x) => `${x.name}=${x.to}`).join(" ") === "Abe=Segun Bea=Sister Miata", JSON.stringify(plan.actors));
    ok("pull plan: scenes and cast the chart did not have are left alone and said", plan.skipped.some((t) => /Gone/.test(t)) && plan.skipped.some((t) => /Cy/.test(t)), JSON.stringify(plan.skipped));
    const bad = planPull(sm, { show: { name: "T", micCount: 12, scenes: [{ id: "x", code: "1", name: "X", cast: ["a"] }], characters: {} }, assign: { x: { a: 40 } } });
    ok("pull plan: a pack above the show's mic count is refused", bad.invalid.length === 1 && !bad.apply.sceneMics.x.a, JSON.stringify(bad.invalid));

    // The producer's sheet (Salvation 2026, "Mic Chart" tab, trimmed): its "***" are exactly the next-scene rule.
    const sheet = [
      ["Scene ", "", "Characters", "", ""],
      ["          ACT I: The Promise"],
      ["Scene 5: Nothing is Broken", "Segun", "Joseph", "12", "Keep"],
      ["", "", "Tamar", "2", "Collect and give to Rabbi in scene 6 ***"],
      ["", "", "Noa ", "3", "Collect and give to small child in scene 6 ***"],
      ["", "", "James", "5", ""],
      ["Scene 6: The Betrothal", "", "Joseph ", "12", "Keep"],
      ["", "", "Rabbi", "2", "Keep"],
      ["", "", "Small Child ", "3", "Collect and change batteries, give to Noa in scene 13"],
      ["", "", "James", "5", "Collect and give to Gabriel in scene 7 ***"],
      ["", "", "Martha Friend", "", ""],
      ["Scene 7: \"You are not going to believe this\"", "", "Gabriel", "5", "Collect and change batteries, return back to Gabriel"],
      ["         Intermission"],
      ["         Act II: Son of David"],
      ["Act II Opening: Rewind "],
      ["Scene 14: The road back", "", "Traveller 1", "9", "Collect and give to crowd member 2 in scene 15 ***"],
      ["", "", "The Herald", "8", ""],
      ["", "", "Martha. ", "6", ""],
      ["Scene 15: No room in the house of David", "", "Crowd member 2 ", "9", "Collect and give to Asher in scene 17"],
      ["", "", "Benny (Now Danny)", "3", ""],
      ["", "", "Caleb (Shepherds)", "7", "Collect"],
      ["", "", "Madman", "6", "Collect"],
    ];
    const rows = sheetRows(sheet);
    ok("sheet rows: scene carried down, act headings kept (Intermission and Opening lines skipped)", rows.length === 17 && rows[0].act === "ACT I: The Promise" && rows.find((r) => r.character === "Traveller 1")?.act === "Act II: Son of David" && rows[3].scene === "Scene 5: Nothing is Broken", JSON.stringify(rows.slice(0, 2)));
    const ids = ["joseph", "tamar", "noa", "james", "rabbi", "child", "martha", "gabriel", "trav1", "herald", "crowd2", "danny", "caleb", "tombs"];
    const nm: Record<string, string> = { joseph: "Joseph", tamar: "Tamar", noa: "Noa", james: "James", rabbi: "Rabbi Ezra", child: "Small Child", martha: "Martha", gabriel: "Gabriel", trav1: "Traveller 1", herald: "Herald", crowd2: "Crowd Member 2", danny: "Danny", caleb: "Caleb", tombs: "Man from the Tombs" };
    const sc5: ChartShow = {
      name: "S", micCount: 15,
      scenes: [
        { id: "g5", code: "7", name: "Scene 5 · Joseph Finds Love", cast: ["joseph", "tamar", "noa", "james"] },
        { id: "g6", code: "8", name: "Scene 6 · The Betrothal", cast: ["joseph", "rabbi", "child", "james", "martha"] },
        { id: "g7", code: "9", name: "Scene 7 · The Big News", cast: ["gabriel"] },
        { id: "g14", code: "17", name: "Scene 14 · The Journey", cast: ["trav1", "herald", "martha"] },
        { id: "g15", code: "18", name: "Scene 15 · No Room", cast: ["crowd2", "danny", "caleb", "tombs"] },
      ],
      characters: Object.fromEntries(ids.map((k) => [k, C(nm[k])])),
    };
    const imp = planImport({ show: sc5, assign: {} }, rows);
    const got = Object.fromEntries(imp.matches.filter((m) => m.charId).map((m) => [m.row.character.trim(), m.charId]));
    ok("import: names match despite Rabbi / The Herald / Martha. / (Now Danny) / (Shepherds)", got["Rabbi"] === "rabbi" && got["The Herald"] === "herald" && got["Martha."] === "martha" && got["Benny (Now Danny)"] === "danny" && got["Caleb (Shepherds)"] === "caleb" && got["Small Child"] === "child", JSON.stringify(got));
    const un = imp.matches.filter((m) => !m.charId).map((m) => m.row.character.trim());
    ok("import: what does not match is listed, not guessed (Martha Friend is not Martha, Madman)", un.join(",") === "Martha Friend,Madman", un.join(","));
    ok("import: act headings land on the first scene after them", imp.acts.g5 === "ACT I: The Promise" && imp.acts.g14 === "Act II: Son of David", JSON.stringify(imp.acts));
    const sheetAssign: ChartAssign = {};
    for (const m of imp.matches) if (m.charId && m.sceneId && m.row.pack) (sheetAssign[m.sceneId] ??= {})[m.charId] = m.row.pack;
    const tight = chartIssues({ show: sc5, assign: sheetAssign }).flatMap((i) => (i.kind === "next" ? [`${i.pack}:${i.from.map((x) => nm[x])}>${i.to.map((x) => nm[x])}`] : []));
    ok("the sheet's *** handovers are exactly the next-scene clashes", tight.join(" | ") === "2:Tamar>Rabbi Ezra | 3:Noa>Small Child | 5:James>Gabriel | 9:Traveller 1>Crowd Member 2", tight.join(" | "));
    const mv = packMoves({ show: sc5, assign: sheetAssign }, "g6", "james");
    const mv2 = packMoves({ show: sc5, assign: sheetAssign }, "g6", "rabbi");
    ok("pack moves: James keeps 5 from scene 5, gives it to Gabriel straight after; Rabbi collects 2 from Tamar (tight)", mv?.keptFrom?.sceneId === "g5" && mv?.give?.chars[0] === "gabriel" && mv.give.tight && mv2?.collect?.chars[0] === "tamar" && mv2.collect.tight, JSON.stringify([mv, mv2]));

    // The .xlsx reader (stored zip entries, shared strings, rich text, numbers).
    const xlsx = makeXlsx("Mic Chart", [["Scene 1: Joseph is Back!", "Segun", "Joseph", 12, "Keep & go"], ["", "", "Benny", 3, "Collect"]]);
    const back = await readXlsxSheet(xlsx, "mic chart");
    ok("xlsx: a tab read back as rows", JSON.stringify(back) === JSON.stringify([["Scene 1: Joseph is Back!", "Segun", "Joseph", "12", "Keep & go"], ["", "", "Benny", "3", "Collect"]]), JSON.stringify(back));
    const y = sm.scenes[1];
    y.mics = { b: 0 };
    sm.characters[1].defaultMic = 1;
    ok("a 0 override means no mic in that scene, whatever the default", effectiveMic(sm, y, "b") === null && effectiveMic(sm, sm.scenes[0], "b") === 1);
    const z = sm.scenes[2];
    z.mics = {};
    assignMic(sm, z, "c", 1);
    ok("assign: whoever loses a mic to someone with none gets none (not their default back)", effectiveMic(sm, z, "c") === 1 && effectiveMic(sm, z, "a") === null, JSON.stringify(z.mics));
  }

  // ---- the mic chart against the Firebase emulator: push, edit on the "page", pull back
  if (process.env.SOUND_CHECK_NO_EMULATOR) console.log("skip mic chart emulator checks (SOUND_CHECK_NO_EMULATOR)");
  else {
    const up = await until(emuUp, 60_000);
    ok(`Firebase emulator on ${EMU_HOST}`, up, up ? "" : emuLog.join("").slice(-600));
    if (up) {
      const DB = `http://${EMU.host}:${EMU.db}`;
      const NS = "ns=demo-mics-default-rtdb";
      const AUTH = `http://${EMU.host}:${EMU.auth}/identitytoolkit.googleapis.com/v1`;
      const admin = async (method: string, path: string, body?: unknown) => {
        const r = await fetch(`${DB}/${path}.json?${NS}`, { method, headers: { Authorization: "Bearer owner" }, body: body === undefined ? undefined : JSON.stringify(body) });
        return r.json() as Promise<any>;
      };
      const google = async (email: string) => {
        const r = await fetch(`${AUTH}/accounts:signInWithIdp?key=fake`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestUri: "http://localhost", returnSecureToken: true, postBody: `id_token=${encodeURIComponent(JSON.stringify({ sub: email, email, email_verified: true }))}&providerId=google.com` }) });
        return ((await r.json()) as { idToken: string }).idToken;
      };
      const as = async (token: string, method: string, path: string, body?: unknown) => fetch(`${DB}/${path}.json?auth=${encodeURIComponent(token)}&${NS}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      await admin("PUT", "micchart", null);
      await api("scene.end");
      await api("settings.sync", { cloud: { apiKey: "fake-api-key", projectId: "demo-mics", databaseURL: "", emulatorHost: EMU_HOST } });
      await api("settings.micchart", { computerName: "Check booth" });
      const st = (await api("micchart.status")).result;
      ok("mic chart status: the emulator page is this app's own copy, with the config in the link", st.ready && st.url === `http://127.0.0.1:${HTTP}/micchart.html` && /#show=.+&c=/.test(st.open), JSON.stringify(st));
      const page = await fetch(st.url);
      ok("… and the app serves micchart.html", page.status === 200 && /Mic chart/.test(await page.text()));

      // Two speakers in a scene of our own: Ruth on mic 5 by default, Naomi with none.
      const ruth = (await api("character.save", { name: "Ruth", gender: "female", defaultMic: 5 })).result.id as string;
      const naomi = (await api("character.save", { name: "Naomi", gender: "female", defaultMic: null })).result.id as string;
      const own = (await api("scene.add", { name: "Chart scene", code: "C1" })).result.id as string;
      await api("scene.cast", { scene: own, cast: [ruth, naomi] });
      await api("assign", { scene: own, character: naomi, mic: 6 });
      await api("cue.add", { scene: own, label: "Both" });
      const list = (await api("scenes.list")).result as { id: string; code: string; cast: { id: string; name: string; mic: number | null }[] }[];
      const sc = list.find((x) => x.id === own)!;
      const act = await api("scene.activate", { scene: sc.id });
      ok("(scene C1 live)", act.ok && ((await status()) as any).activeScene?.id === sc.id, act.error);
      const live1 = await api("micchart.pull", { dryRun: true });
      const live2 = await api("micchart.push");
      ok("pull is refused while a scene is live (and push too)", !live1.ok && /live scene/.test(live1.error ?? "") && !live2.ok && /live scene/.test(live2.error ?? ""), `${live1.error} / ${live2.error}`);
      await api("scene.end");

      const first = await api("micchart.push");
      const reqs = (await admin("GET", "micchart/access/requests")) ?? {};
      const uid = Object.keys(reqs)[0];
      ok("a computer nobody approved cannot push: it files a request and says how to approve it", !first.ok && /Check booth/.test(first.error ?? "") && reqs[uid]?.name === "Check booth", `${first.error} ${JSON.stringify(reqs)}`);
      await admin("PUT", `micchart/access/computers/${uid}`, { name: "Check booth", by: "check", at: Date.now() });
      await admin("PUT", "micchart/access/people/ed@example,com", { by: "check", at: Date.now() });
      const pushed = await api("micchart.push");
      const remoteShows = (await admin("GET", "micchart/shows")) ?? {};
      const id = Object.keys(remoteShows)[0];
      const remote = remoteShows[id];
      ok("approved: push sends scenes, casts and packs", pushed.ok && remote?.show?.scenes?.length === pushed.result.scenes && remote.pushed?.by === "Check booth" && remote.assign?.[sc.id]?.[sc.cast[0].id] === (sc.cast[0].mic ?? undefined), JSON.stringify(pushed.error ?? pushed.result));

      // Someone on the page: Ed (approved) moves the first cast member to another pack, takes the second's away.
      const ed = await google("ed@example.com");
      const stranger = await google("stranger@example.com");
      ok("rules: someone not on the list cannot read the chart", (await as(stranger, "GET", "micchart/shows")).status === 401);
      const a = sc.cast[0];
      const b = sc.cast[1];
      const to = a.mic === 12 ? 11 : 12;
      const edit = await as(ed, "PATCH", `micchart/shows/${id}`, { [`assign/${sc.id}/${a.id}`]: to, [`assign/${sc.id}/${b.id}`]: null, edited: { at: { ".sv": "timestamp" }, by: "ed@example.com" } });
      ok("rules: an approved person edits the chart", edit.status === 200, String(edit.status));
      ok("rules: … but not with a pack number that makes no sense", (await as(ed, "PATCH", `micchart/shows/${id}`, { [`assign/${sc.id}/${a.id}`]: 99 })).status === 401);

      const over = await api("micchart.push");
      ok("push is refused while the chart has changes nobody pulled", !over.ok && /ed@example\.com/.test(over.error ?? ""), over.error);
      const dry = await api("micchart.pull", { dryRun: true });
      const want = [`Scene ${sc.code} · ${a.name}: ${a.mic == null ? "no pack" : `pack ${a.mic}`} → pack ${to}`, `Scene ${sc.code} · ${b.name}: ${b.mic == null ? "no pack" : `pack ${b.mic}`} → no pack`];
      ok("pull dry run lists what would change", dry.ok && want.every((w) => dry.result.changes.includes(w)) && dry.result.edited?.by === "ed@example.com", JSON.stringify(dry.result?.changes ?? dry.error));
      const stale = await api("micchart.pull", { sig: "nope" });
      ok("… a pull for another dry run's changes is refused", !stale.ok && /changed since/.test(stale.error ?? ""));
      const pull = await api("micchart.pull", { sig: dry.result.sig });
      const after = ((await api("scenes.list")).result as typeof list).find((x) => x.id === sc.id)!;
      ok("pull applies it: the new pack, and no pack", pull.ok && after.cast.find((c) => c.id === a.id)?.mic === to && after.cast.find((c) => c.id === b.id)?.mic == null, JSON.stringify(pull.error ?? after.cast));
      ok("… stamped as pulled on the chart", (await admin("GET", `micchart/shows/${id}/pulled`))?.by === "Check booth");
      const again = await api("micchart.push", { dryRun: true });
      ok("… so push is free again, and pushes the same packs back", again.ok && again.result.unpulledEdits === null && (await api("micchart.push")).ok && (await admin("GET", `micchart/shows/${id}/assign/${sc.id}/${a.id}`)) === to && (await admin("GET", `micchart/shows/${id}/assign/${sc.id}/${b.id}`)) === null);
      const nothing = await api("micchart.pull", { dryRun: true });
      ok("… and a second pull has nothing to do", nothing.ok && nothing.result.changes.length === 0, JSON.stringify(nothing.result?.changes));
      // Notes and actor names from the page: the actor comes into StageMics, and a push keeps both on the chart.
      await as(ed, "PATCH", `micchart/shows/${id}`, { [`actors/${a.id}`]: "Sister Ruth", [`notes/${sc.id}/${a.id}`]: "Collect and change batteries", [`acts/${sc.id}`]: "Act I", edited: { at: { ".sv": "timestamp" }, by: "ed@example.com" } });
      const dry2 = await api("micchart.pull", { dryRun: true });
      ok("pull brings actor names too", dry2.ok && dry2.result.actors.includes("Ruth: played by Sister Ruth") && dry2.result.changes.length === 0, JSON.stringify(dry2.result ?? dry2.error));
      const pull2 = await api("micchart.pull", { sig: dry2.result.sig });
      const pushed2 = await api("micchart.push");
      ok("… and a push afterwards keeps the chart's notes, act headings and actor names", pull2.ok && pushed2.ok && (await admin("GET", `micchart/shows/${id}/notes/${sc.id}/${a.id}`)) === "Collect and change batteries" && (await admin("GET", `micchart/shows/${id}/acts/${sc.id}`)) === "Act I" && (await admin("GET", `micchart/shows/${id}/actors/${a.id}`)) === "Sister Ruth", JSON.stringify(pushed2.error ?? ""));
      ok("rules: a note longer than 500 characters is refused", (await as(ed, "PATCH", `micchart/shows/${id}`, { [`notes/${sc.id}/${a.id}`]: "x".repeat(501) })).status === 401);
      await api("scene.remove", { scene: own });
      await api("character.remove", { id: ruth });
      await api("character.remove", { id: naomi });
    }
  }

  // ---- top-level only: one scene per LiveStage group, and LiveStage's cue for a scene inside it still lands
  const grouped = {
    name: "Test show",
    groups: [{ id: "g1", name: "Prologue" }, { id: "g2", name: "Act 2" }],
    scenes: [
      { id: "scene_a", name: "Prologue 1", groupId: "g1" },
      { id: "scene_b", name: "Prologue 2", groupId: "g1" },
      { id: "scene_c", name: "Scene 1" },
      { id: "scene_d", name: "Act 2 opening", groupId: "g2" },
      { id: "scene_e", name: "Act 2 finale", groupId: "g2" },
    ],
  };
  const tl = await api("import.livestage", { from: "json", json: JSON.stringify(grouped), topLevel: true, replace: true });
  const tlist = (await api("scenes.list")).result as { id: string; code: string; name: string; cues: string[] }[];
  ok("top-level import: one scene per group, numbered 1, 2, 3, the old ones deleted", tl.ok && tlist.map((s) => `${s.code} ${s.name}`).join(" | ") === "1 Prologue | 2 Scene 1 | 3 Act 2", JSON.stringify(tl.error ?? tlist.map((s) => `${s.code} ${s.name}`)));
  ok("… scene_c (ungrouped) kept its cue", tlist.find((s) => s.id === "scene_c")?.cues[0] === "Q1 Hello");
  await api("cue.add", { scene: "g2", label: "Opening" });
  osc(SOUND_OSC.sceneActivate, "scene_e");
  ok("… LiveStage activating a scene inside group 2 makes group 2 live", await until(async () => ((await status()) as any).activeScene?.id === "g2"));
  const again = await api("import.livestage", { from: "json", json: JSON.stringify(grouped), dryRun: true });
  ok("… later imports stay top level", again.ok && again.result.topLevel === true && again.result.added.length === 0, JSON.stringify(again.result ?? again.error));

  // ---- a character's new default mic can replace the mics they have in single scenes
  await api("assign", { scene: "scene_c", character: "ch_mary", mic: 4 });
  await api("character.save", { id: "ch_mary", name: "Mary", defaultMic: 2, applyToScenes: true });
  const after2 = (await (await fetch(`http://127.0.0.1:${HTTP}/api/state`)).json()) as any;
  ok("character mic applied to every scene: the scene's own mic is dropped", !("ch_mary" in after2.show.scenes.find((s: any) => s.id === "scene_c").mics) && after2.show.characters.find((c: any) => c.id === "ch_mary").defaultMic === 2);
} catch (e) {
  failures++;
  console.log(`FAIL ${e instanceof Error ? e.stack : e}`);
} finally {
  for (const p of procs) p.kill("SIGTERM");
  // The emulator (npx → firebase-tools → java) is its own process group: stop all of it.
  if (emulator?.pid) {
    try {
      if (process.platform === "win32") emulator.kill();
      else process.kill(-emulator.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  await fake?.close();
  surface.destroy();
  udp.close();
  await sleep(400);
  if (!process.argv.includes("--keep")) rmSync(data, { recursive: true, force: true });
  else console.log(`scratch data: ${data}`);
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
