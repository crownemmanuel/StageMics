// Push / pull of the mic chart (micchart.ts) to the Firebase Realtime Database over REST, no SDK, the same way
// as cloud.ts. Nothing here runs on its own: only the operator's Push and Pull (micchart.push / micchart.pull),
// and the engine refuses both while a scene is live or the recorder runs, so a show never waits on the network.
//
// How this computer gets in: it signs in anonymously (its own account, kept in settings.micchart) and the
// database rules only let it touch /micchart once an admin has approved that account on the chart page
// (Admin → Computers). Until then a push files a request (/micchart/access/requests/<uid>) and says so.

import { hostname } from "node:os";
import { authEndpoints, dbEndpoint } from "./cloud.ts";
import { UserError } from "./errors.ts";
import { chartFromShow, type ChartData, type ChartStamp } from "./micchart.ts";
import type { Settings, SoundShow } from "./model.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const SERVER_TIME = { ".sv": "timestamp" };

export class DeniedError extends UserError {}

export interface MicChartDeps {
  settings: () => Settings;
  show: () => SoundShow;
  saveSettings: () => void;
  log: (m: string) => void;
}

export class MicChartLink {
  private d: MicChartDeps;
  private idToken = "";
  private tokenAt = 0;
  private tokenFor = "";

  constructor(d: MicChartDeps) {
    this.d = d;
  }

  private get cloud() {
    return this.d.settings().sync.cloud;
  }
  private get mc() {
    return this.d.settings().micchart;
  }
  get computerName() {
    return this.mc.computerName || hostname().replace(/\.local$/, "") || "StageMics";
  }
  ready() {
    const c = this.cloud;
    return !!(c.apiKey && c.projectId && (c.databaseURL || c.emulatorHost));
  }
  private need() {
    if (!this.ready()) throw new UserError("Enter the Firebase project first (Settings → Backstage → Cloud: paste the web config)");
  }

  /** A fresh ID token for this computer's anonymous account (signed up once, then refreshed). */
  private async token(): Promise<string> {
    const c = this.cloud;
    const key = `${c.apiKey}|${c.emulatorHost}|${c.projectId}`;
    if (this.idToken && this.tokenFor === key && Date.now() - this.tokenAt < 50 * 60 * 1000) return this.idToken;
    const ep = authEndpoints(c);
    const mc = this.mc;
    if (mc.refreshToken) {
      const r = await fetch(ep.refresh, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(mc.refreshToken)}`, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (r.ok) {
        const j = (await r.json()) as { id_token: string; refresh_token: string; user_id: string };
        this.idToken = j.id_token;
        this.tokenAt = Date.now();
        this.tokenFor = key;
        if (j.refresh_token !== mc.refreshToken || j.user_id !== mc.uid) {
          mc.refreshToken = j.refresh_token;
          mc.uid = j.user_id;
          this.d.saveSettings();
        }
        return this.idToken;
      }
      // A different project, or the account was deleted: a new account (an admin approves it again).
      this.d.log(`mic chart: sign-in refresh failed (${r.status}); signing in as a new computer`);
    }
    const r = await fetch(ep.signUp, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ returnSecureToken: true }), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!r.ok) throw new UserError(`Sign-in failed (${r.status}): turn on Anonymous sign-in in Firebase Authentication. ${(await r.text()).slice(0, 160)}`);
    const j = (await r.json()) as { idToken: string; refreshToken: string; localId: string };
    this.idToken = j.idToken;
    this.tokenAt = Date.now();
    this.tokenFor = key;
    mc.refreshToken = j.refreshToken;
    mc.uid = j.localId;
    this.d.saveSettings();
    return this.idToken;
  }

  private async req(method: "GET" | "PUT" | "PATCH", path: string, body?: unknown): Promise<unknown> {
    const t = await this.token();
    const ep = dbEndpoint(this.cloud);
    let r: Response;
    try {
      r = await fetch(`${ep.base}/${path}.json?auth=${encodeURIComponent(t)}${ep.ns}`, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (e) {
      throw new UserError(`Cannot reach the database: ${e instanceof Error ? e.message : e}`);
    }
    const text = await r.text();
    if (r.status === 401 || r.status === 403) throw new DeniedError(`The database refused ${method} ${path}`);
    if (!r.ok) throw new UserError(`${method} ${path}: ${r.status} ${text.slice(0, 160)}`);
    return text ? JSON.parse(text) : null;
  }

  /** Run `f`; if the rules refuse this computer, file a request for an admin and say so. */
  private async approved<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof DeniedError)) throw e;
      try {
        await this.req("PUT", `micchart/access/requests/${this.mc.uid}`, { name: this.computerName, show: this.d.show().name.slice(0, 80), at: SERVER_TIME });
      } catch (e2) {
        if (!(e2 instanceof DeniedError)) throw e2;
        throw new UserError("The database refused this computer and its request: are the mic chart rules published? (docs/APP.md, Mic chart)");
      }
      throw new UserError(`This computer is waiting to be approved. Open the mic chart, sign in as an admin, and approve “${this.computerName}” under Admin → Computers. Then push again.`);
    }
  }

  private showPath() {
    return `micchart/shows/${this.d.show().showId}`;
  }

  /** The chart as it is in the database for this show (null: never pushed). */
  async fetch(): Promise<ChartData | null> {
    this.need();
    return this.approved(async () => {
      const v = (await this.req("GET", this.showPath())) as Partial<ChartData> | null;
      if (!v || !v.show) return null;
      const show = v.show;
      return { show: { ...show, scenes: (show.scenes ?? []).map((s) => ({ ...s, cast: s.cast ?? [] })), characters: show.characters ?? {} }, assign: v.assign ?? {}, actors: v.actors ?? {}, notes: v.notes ?? {}, acts: v.acts ?? {}, pushed: v.pushed ?? null, pulled: v.pulled ?? null, edited: v.edited ?? null };
    });
  }

  /** Edits on the chart page since this show was last pushed or pulled (by anyone), else null. */
  private async unpulledEdits(): Promise<ChartStamp | null> {
    const [edited, pushed, pulled] = (await Promise.all(["edited", "pushed", "pulled"].map((k) => this.req("GET", `${this.showPath()}/${k}`)))) as (ChartStamp | null)[];
    if (!edited?.at) return null;
    return edited.at > Math.max(pushed?.at ?? 0, pulled?.at ?? 0) ? edited : null;
  }

  async push(o: { dryRun?: boolean; overwrite?: boolean }, micLabel?: (n: number) => string) {
    this.need();
    const show = this.d.show();
    const chart = chartFromShow(show, micLabel);
    const assigned = Object.values(chart.assign).reduce((n, r) => n + Object.keys(r).length, 0);
    const summary = { show: show.name, scenes: chart.show.scenes.length, characters: Object.keys(chart.show.characters).length, assigned };
    return this.approved(async () => {
      const edits = await this.unpulledEdits();
      if (o.dryRun) return { dryRun: true, ...summary, unpulledEdits: edits };
      if (edits && !o.overwrite) throw new UserError(`The chart has changes by ${edits.by} (${new Date(edits.at).toLocaleString()}) that StageMics has not pulled. Pull them first, or push with overwrite to replace them.`);
      // PATCH: the chart's notes, act headings and pull stamp stay. Actor names: StageMics' where it has one.
      const actors: Record<string, string> = {};
      for (const c of show.characters) if (c.actor && chart.show.characters[c.id]) actors[c.id] = c.actor;
      const patch: Record<string, unknown> = { show: chart.show, assign: chart.assign, pushed: { at: SERVER_TIME, by: this.computerName }, edited: null };
      for (const [id, a] of Object.entries(actors)) patch[`actors/${id}`] = a;
      await this.req("PATCH", this.showPath(), patch);
      this.mc.pushed = { showId: show.showId, at: Date.now() };
      this.d.saveSettings();
      this.d.log(`mic chart: pushed “${show.name}” (${summary.scenes} scenes, ${assigned} packs)${edits ? `, replacing changes by ${edits.by}` : ""}`);
      return { ...summary, replaced: edits };
    });
  }

  /** After a pull is applied: stamp it in the database (the page shows it) and here. */
  async markPulled() {
    await this.req("PUT", `${this.showPath()}/pulled`, { at: SERVER_TIME, by: this.computerName });
    this.mc.pulled = { showId: this.d.show().showId, at: Date.now() };
    this.d.saveSettings();
  }
}
