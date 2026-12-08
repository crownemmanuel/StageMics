#!/usr/bin/env node
// Check of the show network (StageNet, shared/stagenet.ts) and moving a show between two StageMics.
// Starts two StageMics of its own (dry run, scratch data folders, test ports) and a pretend LiveStage, all on
// a StageNet port of its own (SOUND_CHECK_STAGENET, default 51449) so nothing real on the network hears them.
// Never touches a desk.
//
//   node app/checkNetwork.ts [--keep]

import { spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeStageNet, encodeStageNet, joinOutline, splitOutline, stageNetBroadcast, StageNetTable, STAGENET_MAX_BYTES, type StageNetHere } from "../shared/stagenet.ts";
import { onShowNetwork } from "./server/peers.ts";
import { networkInterfaces } from "node:os";
import { FakeShader } from "../scripts/fake-shader.ts";

const here = dirname(fileURLToPath(import.meta.url));
const NET = Number(process.env.SOUND_CHECK_STAGENET ?? 51449);
const A_HTTP = Number(process.env.SOUND_CHECK_NET_A ?? 51450);
const B_HTTP = Number(process.env.SOUND_CHECK_NET_B ?? 51460);

let failures = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  if (!cond) failures++;
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return true;
    await sleep(100);
  }
  return false;
}

// ---------------------------------------------------------------- the protocol as plain functions

{
  const scenes = Array.from({ length: 240 }, (_, i) => ({ id: `scene_${i.toString(36)}xxxxxxxx`, name: `Scene ${i} — a long name with ünïcode`, ...(i % 3 ? { g: `grp_${i % 5}` } : {}) }));
  const groups = Array.from({ length: 5 }, (_, i) => ({ id: `grp_${i}`, name: `Group ${i}` }));
  const parts = splitOutline("ls", 7, "Salvation", groups, scenes);
  const biggest = Math.max(...parts.map((p) => Buffer.byteLength(encodeStageNet(p))));
  ok("outline: a long running order is split into datagrams under the size limit", parts.length > 1 && biggest <= STAGENET_MAX_BYTES, `${parts.length} parts, biggest ${biggest} bytes`);
  const back = joinOutline(parts.map((p) => decodeStageNet(encodeStageNet(p)) as never).reverse());
  ok("outline: parts in any order join back to the same running order", !!back && JSON.stringify(back.scenes) === JSON.stringify(scenes) && back.groups.length === 5);
  ok("outline: a missing part means not complete", joinOutline(parts.slice(1) as never) === null);
  ok("decode: other traffic, bad JSON and unknown apps are ignored", decodeStageNet("hello") === null && decodeStageNet("StageNet/1\n{") === null && decodeStageNet('StageNet/1\n{"t":"here","id":"x","app":"word"}') === null);
  const h = decodeStageNet(encodeStageNet({ t: "here", id: "x", app: "stagemics", name: "", version: "1", host: "Mac", addrs: ["1.2.3.4", "nope"], ctl: 99999, ports: { http: 1450, "bad key!": 3 }, protocols: { sound: 2 }, show: "S", showMachine: true, busy: null, status: "", links: [] })) as StageNetHere;
  ok("decode: fields are checked (bad address, port and key dropped, name falls back to the computer)", h.name === "Mac" && h.addrs.length === 1 && h.ctl === 0 && Object.keys(h.ports).join() === "http");
  const pa = decodeStageNet(encodeStageNet({ t: "pair?", id: "s", app: "shader", name: "Cam", req: 3, service: "markers", code: "0421", key: "k", port: 9202 }));
  const pr = decodeStageNet(encodeStageNet({ t: "pair", id: "s", req: 3, ok: false, reason: "Declined" }));
  ok("pair? and pair round trip; a bad code or another service is refused", pa?.t === "pair?" && pa.code === "0421" && pa.key === "k" && pa.port === 9202 && pr?.t === "pair" && pr.ok === false && pr.reason === "Declined" && pr.key === undefined
    && decodeStageNet('StageNet/1\n{"t":"pair?","id":"s","app":"shader","req":1,"service":"markers","code":"12a4"}') === null && decodeStageNet('StageNet/1\n{"t":"pair?","id":"s","app":"shader","req":1,"service":"video","code":"1234"}') === null);
  ok("broadcast address: /24 and none for /32", stageNetBroadcast("172.16.10.78", "255.255.255.0") === "172.16.10.255" && stageNetBroadcast("100.90.1.1", "255.255.255.255") === null);
  const t = new StageNetTable("me");
  t.heard({ ...h, id: "p1" }, "1.2.3.4", 0);
  ok("table: itself is never listed, a peer goes after the stale time, bye forgets at once", !t.heard({ ...h, id: "me" }, "1.1.1.1", 0) && t.list().length === 1 && t.expire(8000) && t.list().length === 0);
  ok("show network addresses: private and loopback yes, internet no", onShowNetwork("192.168.1.5") && onShowNetwork("::ffff:10.0.0.2") && onShowNetwork("127.0.0.1") && !onShowNetwork("8.8.8.8"));
}

// ---------------------------------------------------------------- two StageMics and a pretend LiveStage

const procs: ChildProcess[] = [];
const dirs: string[] = [];
function service(name: string, http: number) {
  const data = mkdtempSync(join(tmpdir(), `sound-net-${name}-`));
  dirs.push(data);
  writeFileSync(join(data, "settings.json"), JSON.stringify({ version: 1, desk: { host: "127.0.0.1", port: 51398, baseChannel: 12, mode: "dry" }, network: { oscEnabled: false, oscPort: http + 1 } }));
  writeFileSync(join(data, "stagenet.json"), JSON.stringify({ id: `check-${name}`, name: `Check ${name}`, manual: [] }));
  const p = spawn(process.execPath, [join(here, "server", "main.ts")], { env: { ...process.env, SOUND_DATA_DIR: data, SOUND_HTTP_PORT: String(http), SOUND_STAGENET_PORT: String(NET), SOUND_KEEP_AWAKE: "0", SLS_AGENT_PORT: "51431", SOUND_SHADER_PAIR_MS: "2500" }, stdio: ["ignore", "pipe", "pipe"] });
  p.stdout!.on("data", () => {});
  p.stderr!.on("data", (d) => process.env.CHECK_VERBOSE && process.stderr.write(d));
  procs.push(p);
  return data;
}
async function api(http: number, cmd: string, args: Record<string, unknown> = {}) {
  const r = await fetch(`http://127.0.0.1:${http}/api/cmd`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cmd, args }) });
  return (await r.json()) as { ok: boolean; result?: any; error?: string };
}
const peers = async (http: number) => ((await api(http, "network.peers")).result?.peers ?? []) as (StageNetHere & { ip: string })[];

// The pretend LiveStage: announces itself and answers who, ping and outline? like LiveStage does.
const lsScenes = [{ id: "scene_a", name: "Prologue" }, { id: "scene_b", name: "Lion", g: "grp_1" }, { id: "scene_c", name: "Den", g: "grp_1" }];
const lsListen = createSocket({ type: "udp4", reuseAddr: true });
const lsCtl = createSocket("udp4");
const lsHere = (): StageNetHere => ({ t: "here", id: "check-livestage", app: "livestage", name: "Check LiveStage", version: "9.9.9", host: "check", addrs: ["127.0.0.1"], ctl: lsCtl.address().port, ports: {}, protocols: { stagenet: 1, sound: 2 }, show: "Pretend show", showMachine: false, busy: null, status: "", links: [] });
const lsOn = (buf: Buffer, r: { address: string; port: number }) => {
  const m = decodeStageNet(buf.toString());
  if (!m || m.id === "check-livestage") return;
  const send = (x: Parameters<typeof encodeStageNet>[0]) => lsCtl.send(encodeStageNet(x), r.port, r.address);
  if (m.t === "who") send(lsHere());
  if (m.t === "ping") send({ t: "pong", id: "check-livestage", n: m.n, app: "livestage", version: "9.9.9" });
  if (m.t === "outline?") for (const part of splitOutline("check-livestage", m.req, "Pretend show", [{ id: "grp_1", name: "The lions" }], lsScenes)) send(part);
};
lsListen.on("message", lsOn);
lsCtl.on("message", lsOn);
await new Promise<void>((r) => lsListen.bind(NET, () => r()));
await new Promise<void>((r) => lsCtl.bind(0, () => r()));
lsListen.setBroadcast(true);
lsCtl.setBroadcast(true);
const lsBeat = setInterval(() => lsCtl.send(encodeStageNet(lsHere()), NET, "127.0.0.1"), 1000);

service("A", A_HTTP);
const dataB = service("B", B_HTTP);

try {
  ok("both StageMics start", await until(async () => (await fetch(`http://127.0.0.1:${A_HTTP}/api/ping`).then((r) => r.ok, () => false)) && (await fetch(`http://127.0.0.1:${B_HTTP}/api/ping`).then((r) => r.ok, () => false)), 15000));
  // Broadcasts reach both on a computer with a network; a computer without one still finds them by address.
  await api(A_HTTP, "network.add", { address: "127.0.0.1" });
  await api(B_HTTP, "network.add", { address: "127.0.0.1" });
  const aSeesB = await until(async () => (await peers(A_HTTP)).some((p) => p.id === "check-B"), 8000);
  const bSeesA = await until(async () => (await peers(B_HTTP)).some((p) => p.id === "check-A"), 8000);
  ok("discovery: each StageMics lists the other", aSeesB && bSeesA);
  const b = (await peers(A_HTTP)).find((p) => p.id === "check-B");
  ok("discovery: name, app, version, ports and protocols are announced", !!b && b.name === "Check B" && b.app === "stagemics" && !!b.version && b.ports.http === B_HTTP && b.protocols.sound === 2 && b.showMachine === false && /Dry run/.test(b.status), JSON.stringify(b));
  ok("discovery: the dLive link is announced (for the desk page)", !!b?.links.some((l) => l.to === "dlive" && l.target === "127.0.0.1:51398" && l.ok === null));
  const on = await api(B_HTTP, "manual.set", { on: true });
  ok("manual takeover is announced at once, so LiveStage and the others show it", on.ok && (await until(async () => { const x = (await peers(A_HTTP)).find((p) => p.id === "check-B"); return x?.takeover === true && /^MANUAL TAKEOVER/.test(x.status); }, 3000)), on.error);
  await api(B_HTTP, "manual.set", { on: false });
  ok("… and its end too", await until(async () => (await peers(A_HTTP)).find((p) => p.id === "check-B")?.takeover === undefined, 3000));
  ok("discovery: LiveStage is listed too", await until(async () => (await peers(A_HTTP)).some((p) => p.app === "livestage")));
  const self = (await api(A_HTTP, "network.peers")).result?.self;
  ok("network.peers says what this StageMics announces", self?.name === "Check A" && self?.app === "stagemics");

  const test = await api(A_HTTP, "network.test", { peer: "Check B" });
  ok("test the link (StageMics): ping and its web port answer", test.ok && test.result.ok === true && test.result.ping.ok && test.result.http?.ok === true, test.result?.message ?? test.error);
  const ltest = await api(A_HTTP, "network.test", { peer: "check-livestage" });
  ok("test the link (LiveStage): ping and its running order", ltest.ok && ltest.result.ok && ltest.result.outline?.scenes === 3, ltest.result?.message ?? ltest.error);
  const nobody = await api(A_HTTP, "network.test", { peer: "Nobody" });
  ok("test the link: an unknown app is a plain error", !nobody.ok && /No app called/.test(nobody.error ?? ""));

  // ---- LiveStage's scenes over the show network: no agent bridge
  const src = await api(A_HTTP, "import.sources");
  ok("import sources list LiveStage on the show network", src.ok && src.result.network?.some((p: { id: string }) => p.id === "check-livestage"));
  const imp = await api(A_HTTP, "import.livestage", { from: "network", peer: "check-livestage" });
  ok("import from LiveStage over the show network", imp.ok && imp.result.added.length === 3 && imp.result.showName === "Pretend show", JSON.stringify(imp.result ?? imp.error));
  const list = await api(A_HTTP, "scenes.list");
  ok("… with LiveStage's ids, names and groups", list.ok && JSON.stringify(list.result.map((s: { id: string }) => s.id)) === JSON.stringify(["scene_a", "scene_b", "scene_c"]), JSON.stringify(list.result?.map((s: { id: string; name: string }) => s.name)));
  const bridge = await api(A_HTTP, "import.livestage", { from: "bridge" });
  ok("the old bridge import, when no bridge runs, points to the show network instead of a dead end", !bridge.ok && /show network/.test(bridge.error ?? ""), bridge.error);

  // ---- moving a show: Send from A, B must answer
  await api(A_HTTP, "show.rename", { name: "Show from A" });
  const before = (await api(B_HTTP, "status")).result?.show?.name;
  const sent = await api(A_HTTP, "peer.sendShow", { peer: "check-B" });
  ok("send my show: offered, waiting for the other side", sent.ok && sent.result.state === "waiting", sent.error);
  const asks = async () => ((await api(B_HTTP, "network.peers")).result?.asks ?? []) as { id: string; kind: string; summary?: { name: string; scenes: number }; from: { name: string } }[];
  ok("… the other StageMics is asked, with what is in it", await until(async () => (await asks()).some((x) => x.kind === "offer" && x.summary?.name === "Show from A" && x.summary.scenes >= 3 && x.from.name === "Check A")), JSON.stringify(await asks()));
  ok("… and nothing changed there yet", (await api(B_HTTP, "status")).result?.show?.name === before);
  const second = await api(A_HTTP, "peer.sendShow", { peer: "check-B" });
  ok("… a second offer while one waits is refused", !second.ok && /already waiting/.test(second.error ?? ""), second.error);
  // While a scene is live there, Import is refused and the show stays.
  const bScene = (await api(B_HTTP, "scenes.list")).result[0].id;
  await api(B_HTTP, "scene.activate", { scene: bScene });
  const offer = (await asks()).find((x) => x.kind === "offer")!;
  const refused = await api(B_HTTP, "peer.answer", { id: offer.id, accept: true });
  ok("… Import is refused while a scene is live, and the show stays", !refused.ok && /live scene/i.test(refused.error ?? "") && (await api(B_HTTP, "status")).result?.show?.name === before, refused.error);
  ok("… the sender hears it could not be opened", await until(async () => ((await api(A_HTTP, "network.peers")).result?.transfers ?? []).some((t: { state: string }) => t.state === "failed"), 6000));
  const busyOffer = await api(A_HTTP, "peer.sendShow", { peer: "check-B" });
  ok("… and a new offer is refused at once while the scene is live there", !busyOffer.ok && /A scene is live/.test(busyOffer.error ?? ""), busyOffer.error);
  await api(B_HTTP, "scene.end");
  await sleep(3100); // the offer rate limit
  await api(A_HTTP, "peer.sendShow", { peer: "check-B" });
  ok("… offered again", await until(async () => (await asks()).some((x) => x.kind === "offer")));
  const offer2 = (await asks()).find((x) => x.kind === "offer")!;
  const accepted = await api(B_HTTP, "peer.answer", { id: offer2.id, accept: true });
  ok("… Import opens it there", accepted.ok && (await api(B_HTTP, "status")).result?.show?.name === "Show from A", accepted.error);
  ok("… the old show is kept as a backup", existsSync(join(dataB, "backups")) && readdirSync(join(dataB, "backups")).length > 0);
  ok("… the desk address there is untouched", (await api(B_HTTP, "status")).result?.desk?.host === "127.0.0.1" && (await api(B_HTTP, "status")).result?.desk?.mode === "dry");
  ok("… the sender sees it opened", await until(async () => ((await api(A_HTTP, "network.peers")).result?.transfers ?? []).some((t: { state: string }) => t.state === "accepted"), 6000));

  // ---- Get its show: B asks A, A must say Send, then B decides
  await api(A_HTTP, "show.rename", { name: "Newer show on A" });
  const got = await api(B_HTTP, "peer.getShow", { peer: "Check A" });
  ok("get its show: asked", got.ok, got.error);
  const aAsks = async () => ((await api(A_HTTP, "network.peers")).result?.asks ?? []) as { id: string; kind: string }[];
  ok("… the other StageMics is asked whether to send", await until(async () => (await aAsks()).some((x) => x.kind === "request")));
  const req = (await aAsks()).find((x) => x.kind === "request")!;
  const yes = await api(A_HTTP, "peer.answer", { id: req.id, accept: true });
  ok("… Send puts the show on the asking screen, marked as asked for", yes.ok && (await until(async () => (await asks()).some((x) => x.kind === "offer" && (x as { requested?: boolean }).requested === true && x.summary?.name === "Newer show on A"))), yes.error);
  const o3 = (await asks()).find((x) => x.kind === "offer")!;
  await api(B_HTTP, "peer.answer", { id: o3.id, accept: false });
  ok("… Not now keeps the show here", (await api(B_HTTP, "status")).result?.show?.name === "Show from A");
  ok("… and the sender hears no", await until(async () => ((await api(A_HTTP, "network.peers")).result?.transfers ?? []).some((t: { state: string }) => t.state === "declined"), 6000));

  // ---- the LAN endpoints: never a web page, never a stranger
  const fromPage = await fetch(`http://127.0.0.1:${B_HTTP}/api/peer/request`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://evil.example" }, body: JSON.stringify({ from: { app: "stagemics", name: "x" }, requestId: "abcdefgh12", httpPort: 1 }) });
  ok("a web page cannot ask (Origin refused)", fromPage.status === 403);
  const junk = await fetch(`http://127.0.0.1:${B_HTTP}/api/peer/offer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ from: { app: "stagemics", name: "x" }, offerId: "abcdefgh12", file: "{}" }) });
  ok("an offer that is not a show file is refused", junk.status === 409);
  const unknown = await fetch(`http://127.0.0.1:${B_HTTP}/api/peer/offer/abcdefgh1234`);
  ok("an unknown offer id says nothing about the show", unknown.status === 404);

  // ---- Shader: pairing over the show network instead of pasting its key (docs/SHADER-STAGENET.md)
  const KEY = "pairing-key-SECRET-7f3a";
  const SHADER_HTTP = Number(process.env.SOUND_CHECK_NET_SHADER ?? 51470);
  const fakeShader = new FakeShader({ key: KEY });
  await fakeShader.listen(SHADER_HTTP);
  const shCtl = createSocket("udp4");
  await new Promise<void>((r) => shCtl.bind(0, "127.0.0.1", () => r()));
  let shFrom = shCtl;
  const heard: any[] = [];
  let answer: ((m: any) => Record<string, unknown> | null) = () => null;
  const shHere = (): StageNetHere => ({ t: "here", id: "check-shader", app: "shader", name: "Check Shader", version: "0.1.9", host: "check", addrs: ["127.0.0.1"], ctl: shFrom.address().port, ports: { recorder: SHADER_HTTP }, protocols: { stagenet: 1, recorder: 1 }, show: null, showMachine: false, busy: null, status: "Not recording", links: [] });
  const shOn = (buf: Buffer, r: { address: string; port: number }) => {
    const m = decodeStageNet(buf.toString());
    if (!m) return;
    heard.push(m);
    if (m.t === "pair?") {
      const a = answer(m);
      if (a) shFrom.send(encodeStageNet({ t: "pair", id: "check-shader", req: m.req, ...a } as never), r.port, r.address);
    }
  };
  shCtl.on("message", shOn);
  // Announced straight to each StageMics' own port (as an answer to its who would be), from the address it is bound to.
  const ctls = [(await api(A_HTTP, "network.peers")).result.self.ctl as number, (await api(B_HTTP, "network.peers")).result.self.ctl as number];
  const shBeat = setInterval(() => {
    for (const c of ctls) shFrom.send(encodeStageNet(shHere()), c, (shFrom.address() as { address: string }).address);
  }, 500);
  try {
    ok("Shader appears on the show network", await until(async () => (await peers(A_HTTP)).some((p) => p.app === "shader")));
    // A. StageMics asks, Shader allows.
    answer = (m) => (m.code && /^\d{4}$/.test(m.code) && !m.key ? { ok: true, key: KEY, port: SHADER_HTTP, can: ["markers", "record"] } : { ok: false, reason: "bad request" });
    const req = await api(A_HTTP, "shader.pair", { peer: "check-shader" });
    ok("Request connection: waiting, with a 4-digit code", req.ok && req.result.state === "waiting" && /^\d{4}$/.test(req.result.code), JSON.stringify(req.result ?? req.error));
    ok("… the request carries the code and no key", await until(() => heard.some((m) => m.t === "pair?" && m.code === req.result?.code && m.service === "markers" && !m.key)));
    ok("… Allow on Shader: StageMics stores the link and connects", await until(async () => (await api(A_HTTP, "shader.status")).result?.state === "connected", 6000), JSON.stringify((await api(A_HTTP, "shader.status")).result?.error));
    const net1 = (await api(A_HTTP, "network.peers")).result;
    ok("… and says Connected", net1.shaderPairing?.state === "connected" && /Connected to Check Shader/.test(net1.shaderPairing.message));
    const st = await (await fetch(`http://127.0.0.1:${A_HTTP}/api/state`)).json() as any;
    ok("… the screens learn there is a key, never the key; the paired Shader is followed by id", st.settings.shader.key === "•" && st.settings.shader.peerId === "check-shader" && st.settings.shader.enabled === true && st.settings.shader.port === SHADER_HTTP);
    ok("… StageMics announces its link to Shader", await until(async () => (await peers(B_HTTP)).find((p) => p.id === "check-A")?.links.some((l) => l.to === "shader" && l.ok === true) ?? false, 4000));

    // ---- starting a recording on Shader (docs/SHADER-STAGENET.md §6)
    const shst = async () => (await api(A_HTTP, "shader.status")).result as { state: string; recording: boolean; canRecord: boolean | null; offerStart: { sceneId: string } | null };
    ok("Shader allowed starting recordings (can: record)", (await shst()).canRecord === true);
    await api(A_HTTP, "cue.add", { scene: "scene_a", label: "Q1" });
    await api(A_HTTP, "cue.add", { scene: "scene_b", label: "Q1" });
    fakeShader.delayMs = 1500; // a slow Shader
    const t0 = performance.now();
    const act = await api(A_HTTP, "scene.activate", { scene: "scene_a" });
    const took = performance.now() - t0;
    ok("a scene goes live without waiting on Shader", act.ok && took < 600, `${Math.round(took)} ms ${act.error ?? ""}`);
    ok("… then StageMics offers to start Shader's recording", (await shst()).offerStart?.sceneId === "scene_a");
    fakeShader.delayMs = 0;
    const ins = await api(A_HTTP, "shader.inputs");
    ok("Shader's cameras, with its defaults", ins.ok && ins.result.inputs.length === 3 && ins.result.inputs.filter((i: { default: boolean }) => i.default).map((i: { id: string }) => i.id).join() === "in1,in2", JSON.stringify(ins.result ?? ins.error));
    const st1 = await api(A_HTTP, "shader.start", { inputs: "default", name: "Check take" });
    ok("Start with the default cameras", st1.ok && st1.result.started === true && fakeShader.starts.at(-1)?.inputs.join() === "in1,in2" && fakeShader.starts.at(-1)?.name === "Check take", JSON.stringify(st1.result ?? st1.error));
    ok("… the live scene's marker follows into the new take, with its real start time", await until(() => fakeShader.events.some((e) => e.body.type === "scene.enter" && (e.body as any).scene?.id === "scene_a"), 8000));
    ok("… and the offer is gone", (await shst()).offerStart === null);
    fakeShader.stopTake();
    await until(async () => (await shst()).recording === false, 6000);
    const st2 = await api(A_HTTP, "shader.start", { inputs: ["in3"] });
    ok("Start with chosen cameras (default take name: show · date)", st2.ok && fakeShader.starts.at(-1)?.inputs.join() === "in3" && / · /.test(fakeShader.starts.at(-1)?.name ?? ""), JSON.stringify(st2.result ?? st2.error));
    fakeShader.stopTake();
    await until(async () => (await shst()).recording === false, 6000);
    fakeShader.allowStart = false;
    const st3 = await api(A_HTTP, "shader.start", {});
    ok("Shader says not allowed (403): said plainly", !st3.ok && /does not let this StageMics start recordings/.test(st3.error ?? ""), st3.error);
    fakeShader.allowStart = true;
    fakeShader.preflight = "No signal on Wide";
    const st4 = await api(A_HTTP, "shader.start", {});
    ok("Shader's pre-flight fails (503): its own reason", !st4.ok && /Shader cannot start: No signal on Wide/.test(st4.error ?? ""), st4.error);
    fakeShader.preflight = null;
    const st5 = await api(A_HTTP, "shader.start", { inputs: ["nope"] });
    ok("unknown cameras (422)", !st5.ok && /does not know/.test(st5.error ?? ""), st5.error);
    await api(A_HTTP, "shader.dismiss", { tonight: true });
    await api(A_HTTP, "scene.activate", { scene: "scene_b" });
    ok("Don't ask again tonight: the next scene does not offer", (await shst()).offerStart === null);
    await api(A_HTTP, "scene.end");
    // Deny, and no answer at all.
    answer = () => ({ ok: false, reason: "Declined" });
    await api(A_HTTP, "shader.pair", { peer: "check-shader" });
    ok("Deny on Shader: StageMics says so", await until(async () => (await api(A_HTTP, "network.peers")).result?.shaderPairing?.state === "declined"));
    answer = () => null;
    await api(A_HTTP, "shader.pair", { address: "127.0.0.1" });
    const wait2 = await api(A_HTTP, "shader.pair", { peer: "check-shader" });
    ok("… one request at a time", !wait2.ok && /Already waiting/.test(wait2.error ?? ""), wait2.error);
    ok("No answer: gives up and says so (60 s; 2.5 s in this check)", await until(async () => (await api(A_HTTP, "network.peers")).result?.shaderPairing?.state === "timeout", 6000));
    // B. Shader asks, StageMics allows (never on its own).
    await api(A_HTTP, "settings.shader", { key: "old-key", host: "10.9.9.9", port: 1 });
    const aCtl = (await api(A_HTTP, "network.peers")).result.self.ctl as number;
    const ask = (req: number, code: string, id = "check-shader") => shCtl.send(encodeStageNet({ t: "pair?", id, app: "shader", name: "Check Shader", req, service: "markers", code, key: KEY, port: SHADER_HTTP }), aCtl, "127.0.0.1");
    const shaderAsks = async () => ((await api(A_HTTP, "network.peers")).result?.shaderAsks ?? []) as { id: string; code: string; from: { name: string } }[];
    heard.length = 0;
    ask(101, "4821");
    ask(102, "4821");
    ask(103, "1111", "never-announced");
    ok("Shader asks: the operator is asked, with the code", await until(async () => (await shaderAsks()).some((x) => x.code === "4821" && x.from.name === "Check Shader")));
    await sleep(500);
    const asks1 = await shaderAsks();
    ok("… once per Shader, nothing from an app that never announced itself, and never the key", asks1.length === 1 && !JSON.stringify(asks1).includes(KEY), JSON.stringify(asks1));
    ok("… and nothing is approved on its own", (await api(A_HTTP, "shader.status")).result?.target === "10.9.9.9:1" && !heard.some((m) => m.t === "pair"));
    const allow = await api(A_HTTP, "shader.answer", { id: asks1[0].id, allow: true });
    ok("… Allow stores its address, port and key and answers ok", allow.ok && (await until(async () => heard.some((m) => m.t === "pair" && m.req === 101 && m.ok === true && !m.key))) && (await until(async () => (await api(A_HTTP, "shader.status")).result?.state === "connected", 6000)));
    ask(104, "2222");
    await until(async () => (await shaderAsks()).length === 1);
    await api(A_HTTP, "shader.answer", { id: (await shaderAsks())[0].id, allow: false });
    ok("… Deny answers no", await until(async () => heard.some((m) => m.t === "pair" && m.req === 104 && m.ok === false && m.reason === "Declined")));
    // Follow by id: Shader moves to another address (DHCP).
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    if (lan) {
      const moved = createSocket("udp4");
      await new Promise<void>((r) => moved.bind(0, lan, () => r()));
      moved.on("message", shOn);
      shFrom = moved;
      ok("the paired Shader moves to a new address: the link follows it", await until(async () => (await api(A_HTTP, "shader.status")).result?.target === `${lan}:${SHADER_HTTP}`, 8000), (await api(A_HTTP, "shader.status")).result?.target);
      shFrom = shCtl;
      await sleep(300);
      moved.close();
    } else console.log("skip follow-by-id check (no network address on this computer)");
    // The key never shows up in logs, status, network.peers or the screens' state.
    await sleep(300);
    const texts = [readFileSync(join(dirs[0], "sound.log"), "utf8"), JSON.stringify((await api(A_HTTP, "status")).result), JSON.stringify((await api(A_HTTP, "network.peers")).result), JSON.stringify((await api(A_HTTP, "shader.status")).result), JSON.stringify(await (await fetch(`http://127.0.0.1:${A_HTTP}/api/state`)).json())];
    ok("the pairing key is never in the log, status, network list or the screens' state", texts.every((t) => !t.includes(KEY)));
  } finally {
    clearInterval(shBeat);
    shCtl.close();
    await fakeShader.close();
  }

  // ---- a StageMics that closes says goodbye
  procs[1].kill("SIGTERM");
  ok("a StageMics that quits leaves the list at once (bye)", await until(async () => !(await peers(A_HTTP)).some((p) => p.id === "check-B"), 4000));
} catch (e) {
  failures++;
  console.log(`FAIL ${e instanceof Error ? e.stack : e}`);
} finally {
  clearInterval(lsBeat);
  for (const p of procs) p.kill("SIGTERM");
  lsListen.close();
  lsCtl.close();
  await sleep(400);
  if (!process.argv.includes("--keep")) for (const d of dirs) rmSync(d, { recursive: true, force: true });
  else console.log(`scratch data: ${dirs.join(" ")}`);
}

console.log(failures ? `\n${failures} network check(s) failed` : "\nall network checks passed");
process.exit(failures ? 1 : 0);
