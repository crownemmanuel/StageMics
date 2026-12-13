// HTTP + WebSocket on one port (1450): the operator screen at /, the backstage phone page at /backstage,
// a small JSON API (/api/…), photo uploads, and one WebSocket (/ws) carrying state and commands.
//
// The operator screen, its WebSocket role and the API answer only this computer unless the operator allows
// other computers (Settings). The backstage page and its WebSocket role answer the whole LAN, and can only
// run the commands spec.ts marks backstage (assign mics, confirm scenes, take someone out of a scene, scene
// notes, the green room look); the mic chart, green room and notes pages (/backstageNote) use that role too.
// The cast photos page (/photos) answers the whole LAN too, but its API (/api/castphotos) wants the key from
// its QR code and can only set characters' photos.

import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { renderSVG } from "uqr";
import { cloudJoinConfig, cloudReady } from "./cloud.ts";
import { UserError, type Engine, type Source } from "./engine.ts";
import { charById } from "./logic.ts";
import { micChartLinks } from "./micchart.ts";
import { SOUND_API_VERSION, SOUND_COMMANDS } from "./spec.ts";
import { MCP_INSTRUCTIONS, mcpCallTool, mcpToolList } from "./mcpTools.ts";
import { PHOTO_DIR, writeAtomic } from "./store.ts";
import { onShowNetwork, type ShowNetwork } from "./peers.ts";

/** MCP protocol versions this endpoint answers (newest first). */
const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** Built screens: SOUND_DIST_DIR (e.g. inside an app bundle), else app/dist next to this file. */
export const DIST_DIR = resolve(process.env.SOUND_DIST_DIR || fileURLToPath(new URL("../dist", import.meta.url)));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2", ".woff": "font/woff", ".json": "application/json", ".ico": "image/x-icon",
};

type Role = "operator" | "backstage";

/** Every screen gets this at least this often (state, meters or a bare heartbeat), so it can tell a dead link. */
const HEARTBEAT_MS = 5000;
const HEARTBEAT = JSON.stringify({ t: "hb" });
/** State patches to the screens are at least this far apart (see broadcast). */
const PATCH_MS = 40;

export interface LogBook {
  lines: { at: number; msg: string }[];
}

const isLoopback = (a: string | undefined) => !!a && (a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1");

/** IPv4 addresses phones could reach, private ranges first. */
export function lanAddresses(): { address: string; name: string }[] {
  const out: { address: string; name: string; rank: number }[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family !== "IPv4" || i.internal) continue;
      const a = i.address;
      const rank = a.startsWith("192.168.") ? 0 : a.startsWith("10.") ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : a.startsWith("169.254.") ? 9 : 5;
      out.push({ address: a, name, rank });
    }
  }
  return out.sort((x, y) => x.rank - y.rank).map(({ address, name }) => ({ address, name }));
}

export function startHttp(engine: Engine, port: number, logBook: LogBook, log: (m: string) => void, net: () => ShowNetwork | null = () => null) {
  const operatorOk = (req: IncomingMessage) => isLoopback(req.socket.remoteAddress) || engine.settings.allowRemoteOperator;

  function links() {
    const lan = engine.rt.lan;
    const ip = engine.settings.sync.lanIp && lan.some((l) => l.address === engine.settings.sync.lanIp) ? engine.settings.sync.lanIp : lan[0]?.address ?? "localhost";
    const local = `http://${ip}:${port}/backstage`;
    const c = engine.settings.sync.cloud;
    let cloud: string | null = null;
    if (cloudReady(c)) {
      const hash = `#c=${Buffer.from(JSON.stringify(cloudJoinConfig(c, engine.show.showId))).toString("base64url")}`;
      cloud = (c.hostedUrl || local) + hash;
    }
    // The key rides in the fragment: the phone sends it with each request, and it never lands in a URL log.
    const ph = engine.settings.photos;
    const photos = ph.enabled && ph.key ? `http://${ip}:${port}/photos#k=${ph.key}` : null;
    return { ip, local, cloud, hosted: !!c.hostedUrl, active: engine.settings.sync.mode === "cloud" ? cloud : local, photos, notes: `http://${ip}:${port}/backstageNote` };
  }

  /** Settings as the screens get them: Shader's pairing key is never sent, only whether there is one ("•"). */
  const screenSettings = () => ({ ...engine.settings, shader: { ...engine.settings.shader, key: engine.settings.shader.key ? "•" : "" }, photos: { ...engine.settings.photos, key: engine.settings.photos.key ? "•" : "" } });

  /** The cast photos page's key (X-Photo-Key), compared in constant time; refused while the page is off. */
  const sha = (v: string) => createHash("sha256").update(v).digest();
  function photoKeyOk(req: IncomingMessage): boolean {
    const ph = engine.settings.photos;
    const given = req.headers["x-photo-key"];
    return ph.enabled && !!ph.key && typeof given === "string" && timingSafeEqual(sha(given), sha(ph.key));
  }
  const fullState = () => ({ apiVersion: SOUND_API_VERSION, show: engine.show, runtime: engine.rt, pending: engine.pendingMics(), settings: screenSettings(), links: links(), log: logBook.lines.slice(-80) });

  async function runCmd(cmd: string, args: Record<string, unknown>, source: Source) {
    try {
      const result = await engine.run(cmd, args, source);
      return { ok: true as const, result: result ?? null };
    } catch (e) {
      if (!(e instanceof UserError)) log(`${cmd} failed: ${e instanceof Error ? e.stack ?? e.message : e}`);
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  }

  const server = createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (e) {
      log(`http ${req.method} ${req.url}: ${e instanceof Error ? e.message : e}`);
      if (!res.headersSent) json(res, e instanceof UserError ? 400 : 500, { ok: false, error: e instanceof UserError ? e.message : "internal error" });
      else res.end();
    }
  });

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    res.setHeader("X-Content-Type-Options", "nosniff");

    if (path === "/api/ping") return json(res, 200, { app: "stagemics", apiVersion: SOUND_API_VERSION, version: engine.rt.appVersion });

    if (path === "/mcp") return mcpHttp(req, res);

    // Another StageMics on the show network offering its show, or asking for this one (peers.ts). These only
    // put a question on this operator screen; they never import or export anything by themselves.
    if (path.startsWith("/api/peer/")) return peerRoute(req, res, path);

    if (path === "/api/castphotos" || path.startsWith("/api/castphotos/")) return castPhotosRoute(req, res, path);

    if (path.startsWith("/api/")) {
      if (!operatorOk(req)) return json(res, 403, { ok: false, error: "The Sound app's API only answers this computer" });
      // A web page elsewhere must not drive the desk through this computer's browser.
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) && !engine.settings.allowRemoteOperator) return json(res, 403, { ok: false, error: "cross-origin request refused" });
      if (path === "/api/state" && req.method === "GET") return json(res, 200, fullState());
      if (path === "/api/status" && req.method === "GET") return json(res, 200, engine.status());
      if (path === "/api/commands" && req.method === "GET") return json(res, 200, SOUND_COMMANDS);
      if (path === "/api/qr" && req.method === "GET") {
        const text = url.searchParams.get("text") ?? "";
        if (!text || text.length > 2000) return json(res, 400, { ok: false, error: "text is required" });
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
        return res.end(renderSVG(text, { ecc: "M", border: 2, whiteColor: "#FFFFFF", blackColor: "#0B0D12" }));
      }
      const photo = /^\/api\/photo\/([\w-]+)$/.exec(path);
      if (photo && req.method === "POST") return uploadPhoto(req, res, photo[1], "api", 12_000_000);
      // A show file can carry photos: bigger than a command, so it has its own upload (the file's text as the body).
      if (path === "/api/show/import" && req.method === "POST") {
        const body = (await readJson(req, 64_000_000)) as { json?: string; dryRun?: boolean; desk?: boolean } | null;
        if (typeof body?.json !== "string") return json(res, 400, { ok: false, error: "json (the show file's text) is required" });
        const r = await runCmd("show.import", { json: body.json, dryRun: body.dryRun === true, desk: body.desk === true }, "ui");
        return json(res, r.ok ? 200 : 400, r);
      }
      if (req.method === "POST") {
        const body = (await readJson(req, 16_000_000)) as { cmd?: string; args?: Record<string, unknown> } | null;
        const cmd = path === "/api/cmd" ? body?.cmd ?? "" : decodeURIComponent(path.slice(5));
        const args = path === "/api/cmd" ? body?.args ?? {} : ((body ?? {}) as Record<string, unknown>);
        const source: Source = req.headers["x-sound-source"] === "mcp" ? "mcp" : "api";
        const r = await runCmd(cmd, args, source);
        return json(res, r.ok ? 200 : 400, r);
      }
      return json(res, 404, { ok: false, error: "not found" });
    }

    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { ok: false, error: "method not allowed" });

    // The cast photos phone page; its link (with the key) is in Settings → General.
    if (path === "/photos") return sendFile(res, join(DIST_DIR, "castphotos.html"), "no-cache");
    if (path === "/photos/") {
      // The page's assets are relative to "/": send the browser there (it keeps the #k=… key).
      res.writeHead(302, { Location: "/photos" });
      return res.end();
    }
    if (path.startsWith("/photos/")) {
      const file = path.slice(8);
      if (!/^[\w.-]+$/.test(file)) return notFound(res);
      return sendFile(res, join(PHOTO_DIR, file), "public, max-age=31536000, immutable");
    }
    if (path === "/backstage" || path === "/backstage/" || path === "/backstage.html") return sendFile(res, join(DIST_DIR, "backstage.html"), "no-cache");
    // Backstage notes: every scene with the crew's note, editable from any device on the show network.
    if (/^\/backstage-?notes?\/?$/i.test(path)) return sendFile(res, join(DIST_DIR, "backstagenote.html"), "no-cache");
    // The mic chart on the show network: http://<this computer>:1450/micchart on an iPad or laptop. The page
    // asks for its Firebase web config where Firebase Hosting would answer it, so the same page works in both
    // places; that config is the public web config (the database rules decide who may read or write).
    if (path === "/micchart" || path === "/micchart/") return sendFile(res, join(DIST_DIR, "micchart.html"), "no-cache");
    // The green room TV: same feed as the backstage phones, nothing to sign in to, nothing it can change.
    if (path === "/greenroom" || path === "/greenroom/") return sendFile(res, join(DIST_DIR, "greenroom.html"), "no-cache");
    if (path === "/__/firebase/init.json") {
      const l = micChartLinks(engine.settings.sync.cloud, engine.settings.micchart.hostedUrl, engine.show.showId, "");
      if (!l) return notFound(res);
      const cfg = { ...l.config, show: engine.show.showId };
      // An emulator on this computer is "127.0.0.1" only to this computer; an iPad reaches it by our address.
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (cfg.emu && host) cfg.emu = cfg.emu.replace(/^(127\.0\.0\.1|localhost)(?=:)/, host);
      return json(res, 200, cfg);
    }
    if (path === "/" || path === "/index.html") {
      if (!operatorOk(req)) {
        res.writeHead(302, { Location: "/backstage" });
        return res.end();
      }
      return sendFile(res, join(DIST_DIR, "index.html"), "no-cache");
    }
    const file = normalize(join(DIST_DIR, decodeURIComponent(path)));
    if (!file.startsWith(DIST_DIR + sep)) return notFound(res);
    return sendFile(res, file, path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
  }

  /**
   * MCP over HTTP (streamable HTTP, stateless, JSON answers): what an agent connects to with nothing installed,
   * `claude mcp add --transport http stagemics http://127.0.0.1:1450/mcp`. Same tools as `node app/mcp.ts`.
   * This computer only (unless the operator screen is allowed from others), and never from a web page.
   */
  async function mcpHttp(req: IncomingMessage, res: ServerResponse) {
    if (!operatorOk(req)) return json(res, 403, { error: "StageMics only takes agents on this computer (Settings → This computer)" });
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return json(res, 403, { error: "cross-origin request refused" });
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" });
      return res.end();
    }
    const body = await readJson(req, 16_000_000).catch(() => undefined);
    const one = async (m: unknown) => {
      const r = (m && typeof m === "object" ? m : {}) as { id?: string | number | null; method?: string; params?: Record<string, unknown> };
      const reply = (result: unknown) => ({ jsonrpc: "2.0", id: r.id ?? null, result });
      const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: r.id ?? null, error: { code, message } });
      if (r.id === undefined) return null; // a notification (notifications/initialized…): nothing to answer
      switch (r.method) {
        case "initialize": {
          const asked = typeof r.params?.protocolVersion === "string" ? r.params.protocolVersion : "";
          return reply({ protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "stagemics", version: engine.rt.appVersion }, instructions: MCP_INSTRUCTIONS });
        }
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: mcpToolList() });
        case "tools/call": {
          const name = typeof r.params?.name === "string" ? r.params.name : "";
          const args = (r.params?.arguments && typeof r.params.arguments === "object" ? r.params.arguments : {}) as Record<string, unknown>;
          return reply(await mcpCallTool(name, args, (cmd, a) => engine.run(cmd, a, "mcp")));
        }
        default:
          return fail(-32601, `Method not found: ${String(r.method)}`);
      }
    };
    if (body === undefined || body === null) return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    const out = Array.isArray(body) ? (await Promise.all(body.map(one))).filter(Boolean) : await one(body);
    if (!out || (Array.isArray(out) && !out.length)) {
      res.writeHead(202);
      return res.end();
    }
    return json(res, 200, out);
  }

  async function peerRoute(req: IncomingMessage, res: ServerResponse, path: string) {
    const n = net();
    if (!n) return json(res, 404, { ok: false, error: "The show network is off on that computer" });
    const ip = (req.socket.remoteAddress ?? "").replace(/^::ffff:/i, "");
    if (!onShowNetwork(ip)) return json(res, 403, { ok: false, error: "Only computers on the show network" });
    // Never a web page: only another StageMics (no Origin header).
    if (req.headers.origin) return json(res, 403, { ok: false, error: "cross-origin request refused" });
    try {
      if (req.method === "POST" && path === "/api/peer/offer") return json(res, 200, { ok: true, ...n.offered(ip, await readJson(req, 66_000_000)) });
      if (req.method === "POST" && path === "/api/peer/request") return json(res, 200, { ok: true, ...n.requested(ip, await readJson(req, 100_000)) });
      const m = /^\/api\/peer\/(offer|request)\/([\w-]{8,64})$/.exec(path);
      if (req.method === "GET" && m) {
        const o = n.outcome(m[2]);
        return o ? json(res, 200, { ok: true, ...o }) : json(res, 404, { ok: false, state: "expired", error: "unknown" });
      }
    } catch (e) {
      return json(res, e instanceof UserError ? 409 : 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    return json(res, 404, { ok: false, error: "not found" });
  }

  /**
   * The cast photos page: GET the cast (name, actor, mic, photo), POST /api/castphotos/<id> a photo the phone
   * already made small. Anyone on the network with the key; a web page elsewhere cannot use it (Origin).
   */
  async function castPhotosRoute(req: IncomingMessage, res: ServerResponse, path: string) {
    const origin = req.headers.origin;
    if (origin && origin.replace(/^https?:\/\//, "") !== req.headers.host) return json(res, 403, { ok: false, error: "cross-origin request refused" });
    if (!engine.settings.photos.enabled) return json(res, 403, { ok: false, error: "Cast photos are switched off in StageMics (Settings → General)", off: true });
    if (!photoKeyOk(req)) return json(res, 403, { ok: false, error: "This link is out of date: scan the QR code in StageMics again (Settings → General → Cast photos)", badKey: true });
    if (path === "/api/castphotos" && req.method === "GET") {
      const show = engine.show;
      return json(res, 200, {
        ok: true,
        show: show.name,
        characters: show.characters.map((c) => ({ id: c.id, name: c.name, actor: c.actor ?? "", mic: c.defaultMic, gender: c.gender, palette: c.palette, photo: c.photo, thumb: c.thumb })),
      });
    }
    const m = /^\/api\/castphotos\/([\w-]+)$/.exec(path);
    if (m && req.method === "POST") return uploadPhoto(req, res, m[1], "photos", 4_000_000);
    return json(res, 404, { ok: false, error: "not found" });
  }

  async function uploadPhoto(req: IncomingMessage, res: ServerResponse, id: string, source: Source, limit: number) {
    const c = charById(engine.show, id);
    if (!c) return json(res, 404, { ok: false, error: "no such character" });
    const body = (await readJson(req, limit)) as { data?: string; thumb?: string; type?: string } | null;
    const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(body?.data ?? "");
    if (!m) return json(res, 400, { ok: false, error: "data must be an image data URL (jpeg, png or webp)" });
    const file = `${id}-${Date.now().toString(36)}.${m[1] === "jpeg" ? "jpg" : m[1]}`;
    writeAtomic(join(PHOTO_DIR, file), Buffer.from(m[2], "base64"));
    const old = c.photo;
    const r = await runCmd("character.photo", { id, photo: file, thumb: body?.thumb ?? null }, source);
    // Retaken: the old photo's file goes. Refused: the new one does.
    const drop = r.ok ? (old && old !== file ? old : null) : file;
    if (drop) {
      try {
        unlinkSync(join(PHOTO_DIR, drop));
      } catch {
        /* already gone */
      }
    }
    return json(res, r.ok ? 200 : 400, { ...r, photo: file });
  }

  // ---------------------------------------------------------------- WebSocket

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16_000_000 });
  const clients = new Map<WebSocket, Role>();

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/ws") return socket.destroy();
    const role: Role = url.searchParams.get("role") === "operator" ? "operator" : "backstage";
    if (role === "operator" && !operatorOk(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.set(ws, role);
      const alive = { ok: true };
      let beats = 0;
      ws.on("pong", () => (alive.ok = true));
      const ping = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        // Pages cannot see pings: this lets a screen notice a service that froze or a link that died silently.
        ws.send(HEARTBEAT);
        // A ping every other beat (10 s); no pong by the next one and the socket is dropped.
        if (++beats % 2) return;
        if (!alive.ok) return ws.terminate();
        alive.ok = false;
        ws.ping();
      }, HEARTBEAT_MS);
      ws.on("close", () => {
        clients.delete(ws);
        clearInterval(ping);
      });
      ws.on("error", () => {});
      ws.on("message", async (raw) => {
        let m: { t?: string; id?: number; cmd?: string; args?: Record<string, unknown> };
        try {
          m = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (m.t !== "cmd" || typeof m.cmd !== "string") return;
        const r = await runCmd(m.cmd, m.args ?? {}, role === "operator" ? "ui" : "backstage");
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "res", id: m.id, ...r }));
      });
      if (role === "operator") ws.send(JSON.stringify({ t: "state", ...fullState() }));
      else ws.send(JSON.stringify({ t: "backstage", view: engine.backstage() }));
    });
  });

  let lastBackstage = "";
  let backstageInputs = "";
  /**
   * The phones' view comes from the show and a few runtime fields only. Building it (character thumbnails
   * included) for every runtime change, many a second during fades and while audio runs, is wasted work.
   */
  function backstageChanged(showChanged: boolean): boolean {
    const rt = engine.rt;
    const inputs = JSON.stringify([rt.signal, rt.activeSceneId, rt.nextSceneId, rt.nextPinned]);
    if (!showChanged && inputs === backstageInputs) return false;
    backstageInputs = inputs;
    return true;
  }
  /**
   * Engine changed: tell every screen what it needs. The first change goes out at once (a button press shows
   * straight away); more within the next 40 ms go out together at the end of it. Someone riding a mic's
   * fader on the desk is 50 reports a second, and each patch is the whole runtime for every screen to redraw.
   */
  let patchAt = 0;
  let patchWaiting: { show: boolean; settings: boolean; runtime: boolean } | null = null;
  let patchTimer: ReturnType<typeof setTimeout> | null = null;
  function broadcast(what: { show: boolean; settings: boolean; runtime: boolean }) {
    if (patchWaiting) {
      patchWaiting.show ||= what.show;
      patchWaiting.settings ||= what.settings;
      patchWaiting.runtime ||= what.runtime;
      return;
    }
    const wait = Math.min(PATCH_MS, patchAt + PATCH_MS - Date.now());
    if (wait <= 0) return sendPatch(what);
    patchWaiting = { ...what };
    patchTimer = setTimeout(() => {
      const w = patchWaiting!;
      patchWaiting = null;
      patchTimer = null;
      try {
        sendPatch(w);
      } catch (e) {
        log(`updating the screens: ${e instanceof Error ? e.message : e}`);
      }
    }, wait);
  }
  function sendPatch(what: { show: boolean; settings: boolean; runtime: boolean }) {
    patchAt = Date.now();
    const op: Record<string, unknown> = { t: "patch" };
    if (what.show) op.show = engine.show;
    if (what.settings) {
      op.settings = screenSettings();
      op.links = links();
    }
    if (what.runtime || what.show) {
      op.runtime = engine.rt;
      op.pending = engine.pendingMics();
      op.links = links();
    }
    const opMsg = JSON.stringify(op);
    let bsMsg: string | null = null;
    // Settings matter to the phones' view only through the green room look; lastBackstage drops repeats.
    if ((what.show || what.runtime || what.settings) && backstageChanged(what.show || what.settings)) {
      const view = JSON.stringify(engine.backstage());
      if (view !== lastBackstage) {
        lastBackstage = view;
        bsMsg = `{"t":"backstage","view":${view}}`;
      }
    }
    for (const [ws, role] of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      // A screen that stopped reading (a sleeping laptop) is dropped instead of piling up state for it;
      // it reconnects and gets the whole state again.
      if (ws.bufferedAmount > 8 * 1024 * 1024) {
        ws.terminate();
        continue;
      }
      if (role === "operator") ws.send(opMsg);
      else if (bsMsg) ws.send(bsMsg);
    }
  }

  /** Levels and the recorder's pulse (~10 Hz): operator screens only, never with the state patches. */
  function sendMeters(frame: unknown) {
    const msg = JSON.stringify({ t: "meters", frame });
    for (const [ws, role] of clients) if (role === "operator" && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 256 * 1024) ws.send(msg);
  }

  function sendLog(line: { at: number; msg: string }) {
    const msg = JSON.stringify({ t: "log", line });
    for (const [ws, role] of clients) if (role === "operator" && ws.readyState === WebSocket.OPEN) ws.send(msg);
  }

  server.listen(port, "0.0.0.0", () => log(`http://localhost:${port} (operator) · backstage at ${links().local}`));
  server.on("error", (e: NodeJS.ErrnoException) => {
    log(`http: ${e.message}`);
    // Port taken at start: nothing can work, so say so and stop (an embedding shell sees the exit).
    if (e.code === "EADDRINUSE" && !server.listening) process.exit(2);
  });

  return {
    server,
    broadcast,
    sendMeters,
    sendLog,
    links,
    close() {
      if (patchTimer) clearTimeout(patchTimer);
      for (const ws of clients.keys()) ws.terminate();
      wss.close();
      server.close();
    },
  };
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function notFound(res: ServerResponse) {
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
}

function sendFile(res: ServerResponse, file: string, cache: string) {
  if (!existsSync(file) || !statSync(file).isFile()) {
    if (file.endsWith(".html")) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("The Sound app's screens are not built yet: run `pnpm ui:build` (or start it with `pnpm dev`).");
    }
    return notFound(res);
  }
  res.writeHead(200, { "Content-Type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "Cache-Control": cache });
  const stream = createReadStream(file);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      // Too large: keep reading (and dropping) so the caller gets an answer instead of a cut connection.
      if (size <= limit) chunks.push(c);
    });
    req.on("end", () => {
      if (size > limit) return fail(new UserError(`request too large (${Math.round(size / 1e6)} MB, the limit is ${Math.round(limit / 1e6)} MB)`));
      if (!chunks.length) return ok(null);
      try {
        ok(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        fail(new UserError("body must be JSON"));
      }
    });
    req.on("error", fail);
  });
}
