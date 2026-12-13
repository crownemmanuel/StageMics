// The mic chart (hosted page): approved people sign in with Google and plan which body pack each speaking
// character wears in each scene. StageMics pushes the show here and pulls the packs back (docs/APP.md, Mic
// chart). The page talks straight to the Firebase Realtime Database with the Firebase SDK; the database rules
// decide who may read and write, not this page.
//
// Config: from the link StageMics opens (#c=…, public values), else Firebase Hosting's /__/firebase/init.json.

import "./app.css";
import { initializeApp, type FirebaseApp } from "firebase/app";
import { GoogleAuthProvider, connectAuthEmulator, getAuth, onAuthStateChanged, signInWithCredential, signInWithPopup, signOut, type Auth, type User } from "firebase/auth";
import { connectDatabaseEmulator, getDatabase, onValue, ref, remove, serverTimestamp, set, update, type Database } from "firebase/database";
import { Fragment, createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { actorOf, chartIssues, emailKey, keyEmail, packMoves, packOf, packTimeline, planImport, readChartConfig, sheetRows, speaking, wearers, type ChartData, type ChartIssue, type ChartPageConfig, type ChartScene, type ChartStamp, type PackMove, type SheetRow } from "../../server/micchart.ts";
import { readXlsxSheet, xlsxSheetNames } from "../../server/xlsx.ts";
import { AVATAR_PALETTE, emulatorPorts, type BackstageView } from "../../server/model.ts";
import { AskDialog, Avatar, Icon, ask, cx } from "./lib/ui.tsx";
import { servedByStage, stageCmd, useStageLive, type StageLive } from "./lib/stageFeed.ts";
import { GreenroomControls } from "./greenroom/Controls.tsx";

// ---------------------------------------------------------------- setup

const PACK_COLORS = ["#B8F25C", "#FF8E84", "#A78BFA", "#FFB547", "#8FE3F5", "#F59BD0", "#7FD4A0", "#FFD58F", "#7FA2E8", "#E4DAFF", "#C89B6A", "#5EE6C8", "#FF6B5E", "#B9C2FF", "#E8E27F", "#9FD8FF"];
const packColor = (n: number) => PACK_COLORS[(n - 1) % PACK_COLORS.length];

const hash = () => new URLSearchParams(location.hash.slice(1));
const SHOW_KEY = "micchart.show";
const local = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

interface Fb {
  app: FirebaseApp;
  auth: Auth;
  db: Database;
  cfg: ChartPageConfig;
}

/** The show the StageMics that served this page has open, when it did. */
let servedShow: string | null = null;

async function loadConfig(): Promise<ChartPageConfig | null> {
  const c = hash().get("c");
  if (c) {
    const cfg = readChartConfig(c);
    if (cfg) {
      local.set("micchart.config", c);
      return cfg;
    }
  }
  try {
    const r = await fetch("/__/firebase/init.json");
    if (r.ok) {
      // Firebase Hosting answers this, and so does StageMics for the page on the show network (with the
      // show it has open, and its emulator when it uses one).
      const j = (await r.json()) as Partial<ChartPageConfig> & { show?: string };
      if (j.show) servedShow = j.show;
      if (j.apiKey && j.projectId) return { apiKey: j.apiKey, projectId: j.projectId, databaseURL: j.databaseURL || `https://${j.projectId}-default-rtdb.firebaseio.com`, authDomain: j.authDomain || `${j.projectId}.firebaseapp.com`, ...(j.emu ? { emu: j.emu } : {}) };
    }
  } catch {
    /* not on Firebase Hosting */
  }
  const kept = local.get("micchart.config");
  return kept ? readChartConfig(kept) : null;
}

function connect(cfg: ChartPageConfig): Fb {
  const app = initializeApp({ apiKey: cfg.apiKey, authDomain: cfg.authDomain, databaseURL: cfg.databaseURL, projectId: cfg.projectId });
  const auth = getAuth(app);
  const db = getDatabase(app);
  if (cfg.emu) {
    const e = emulatorPorts(cfg.emu);
    connectAuthEmulator(auth, `http://${e.host}:${e.auth}`, { disableWarnings: true });
    connectDatabaseEmulator(db, e.host, e.db);
  }
  return { app, auth, db, cfg };
}

/** A database value, live. `undefined` while loading, `null` when missing, `Error` when the rules refuse. */
function useValue<T>(db: Database | null, path: string | null): T | null | undefined | Error {
  const [v, setV] = useState<T | null | undefined | Error>(undefined);
  useEffect(() => {
    setV(undefined);
    if (!db || !path) return;
    return onValue(
      ref(db, path),
      (s) => setV((s.val() as T) ?? null),
      (e) => setV(e),
    );
  }, [db, path]);
  return v;
}

const when = (at: number | undefined | null) => (at ? new Date(at).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");

// ---------------------------------------------------------------- live scene (page served by StageMics)

/** The chart as StageMics has it now (who wears which mic per scene), for the view-only page. */
function chartFromStage(v: BackstageView): ChartData {
  const characters: ChartData["show"]["characters"] = {};
  for (const c of v.characters) characters[c.id] = { name: c.name, gender: c.gender, palette: c.palette, thumb: c.thumb ?? "", actor: "" };
  const assign: ChartData["assign"] = {};
  for (const s of v.scenes) assign[s.id] = Object.fromEntries(Object.entries(s.mics).filter(([, n]) => n > 0));
  return {
    show: { name: v.showName, micCount: v.micCount, scenes: v.scenes.map((s) => ({ id: s.id, code: s.code, name: s.name, cast: s.cast.filter((id) => characters[id]) })), characters },
    assign,
  };
}

/** True where nothing may be changed: the page opened on the show network without signing in. */
const ViewOnly = createContext(false);
const noEdit: Edit = { pack: () => {}, packs: () => {}, note: () => {}, actor: () => {}, act: () => {} };

/**
 * The page on the show network, no sign-in: the scene list and the grid as StageMics has them right now,
 * with the live scene in green. Edit moves people between mics in a scene or takes them out of it, through
 * StageMics (what the backstage page may do); "Sign in to edit" opens the full chart (packs, notes, actors).
 */
function StageView({ onSignIn, canSignIn }: { onSignIn: () => void; canSignIn: boolean }) {
  const live = useStageLive();
  const data = useMemo(() => (live ? chartFromStage(live.view) : null), [live]);
  type ViewTab = "scene" | "grid" | "greenroom";
  const [tab, setTab] = useState<ViewTab>(() => {
    const t = local.get("micchart.viewTab");
    return t === "grid" || t === "greenroom" ? t : "scene";
  });
  const go = (t: ViewTab) => {
    setTab(t);
    local.set("micchart.viewTab", t);
  };
  // Edit: drag people between mics in a scene, or out of it (StageMics checks what the page may change).
  const [board, setBoard] = useState(false);
  const toggleBoard = () => {
    if (!board && tab !== "scene") go("scene");
    setBoard(!board);
  };
  return (
    <ViewOnly.Provider value={true}>
      <div className="flex min-h-dvh flex-col">
        <header className="no-print flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-line px-6 py-4">
          <Logo small />
          {data && <span className="text-[17px] font-black text-soft">{data.show.name}</span>}
          <nav className="flex flex-wrap gap-1.5" aria-label="Views">
            {(["scene", "grid", "greenroom"] as const).map((t) => (
              <button key={t} type="button" onClick={() => go(t)} aria-current={tab === t ? "page" : undefined} className={cx("min-h-11 rounded-full px-5 py-2 text-[15px] font-black", tab === t ? "bg-sel text-text" : "text-muted")}>
                {t === "greenroom" ? "Green room" : TAB_LABEL[t]}
              </button>
            ))}
          </nav>
          <span className="flex-1" />
          <span className="text-[13px] font-extrabold text-muted">{!live ? "Connecting to StageMics…" : board ? "Live from StageMics · editing mics" : "Live from StageMics · view only"}</span>
          {data && tab !== "greenroom" && (
            <button type="button" onClick={toggleBoard} aria-pressed={board} className={cx("inline-flex min-h-11 items-center gap-2 rounded-full px-4 py-2 text-[14px] font-black", board ? "bg-lime text-ink" : "bg-chip text-soft")}>
              <Icon name={board ? "check" : "edit"} size={16} stroke={2.6} />
              {board ? "Done" : "Edit"}
            </button>
          )}
          {canSignIn && (
            <button type="button" onClick={onSignIn} className="min-h-11 rounded-full bg-chip px-4 py-2 text-[14px] font-black text-soft">
              Sign in to edit
            </button>
          )}
        </header>
        {!data ? (
          <Empty>Connecting to StageMics…</Empty>
        ) : tab === "greenroom" ? (
          <main className="mx-auto flex w-full max-w-[760px] flex-col gap-4 px-5 pt-5 pb-10">
            <h1 className="text-[24px] font-black">Green room display</h1>
            <p className="text-sm font-extrabold text-muted">What the green room TV shows. Changes appear on it straight away.</p>
            <GreenroomControls view={live?.view ?? null} set={(patch) => stageCmd("greenroom.set", patch)} link={`${location.origin}/greenroom`} />
          </main>
        ) : tab === "grid" ? <GridView data={data} edit={noEdit} live={live} /> : <SceneView data={data} edit={noEdit} live={live} board={board} />}
        {board && <AskDialog />}
      </div>
    </ViewOnly.Provider>
  );
}

// ---------------------------------------------------------------- shell

function Root() {
  const [fb, setFb] = useState<Fb | null>(null);
  const [cfgMissing, setCfgMissing] = useState(false);
  const [user, setUser] = useState<User | null | undefined>(undefined);
  // On the show network the page opens view-only (no sign-in) unless this device chose to edit.
  const [stage, setStage] = useState<boolean | undefined>(undefined);
  const [editing, setEditing] = useState(() => local.get("micchart.mode") === "edit" || !!hash().get("c"));
  const edit = (on: boolean) => {
    setEditing(on);
    local.set("micchart.mode", on ? "edit" : "view");
  };
  useEffect(() => {
    void servedByStage().then(setStage);
    void loadConfig().then((cfg) => {
      if (!cfg) return setCfgMissing(true);
      const f = connect(cfg);
      setFb(f);
      onAuthStateChanged(f.auth, (u) => {
        setUser(u);
        // A saved sign-in whose account is gone or revoked would leave the page waiting
        // forever for the database; drop it and show the sign-in screen again.
        u?.getIdToken().catch((e: { code?: string }) => {
          if (e?.code !== "auth/network-request-failed") void signOut(f.auth);
        });
      });
    });
  }, []);
  if (stage === undefined) return <Centered><p className="font-extrabold text-muted">Loading…</p></Centered>;
  if (stage && (!editing || cfgMissing)) return <StageView canSignIn={!cfgMissing} onSignIn={() => edit(true)} />;
  if (cfgMissing)
    return (
      <Centered>
        <h1 className="text-[28px] font-black">No Firebase project</h1>
        <p className="font-extrabold text-muted">Open the mic chart from StageMics (Settings → Backstage → Mic chart → Open the mic chart), or use the page on the Firebase Hosting site.</p>
      </Centered>
    );
  if (!fb || user === undefined) return <Centered><p className="font-extrabold text-muted">Loading…</p></Centered>;
  return (
    <>
      {stage && (
        <button type="button" onClick={() => edit(false)} className="no-print fixed right-4 bottom-4 z-50 min-h-11 rounded-full border border-line2 bg-card px-4 py-2 text-[14px] font-black text-soft shadow-lg">
          View only (live)
        </button>
      )}
      {!user ? <SignIn fb={fb} /> : <Gate fb={fb} user={user} />}
    </>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center p-6">
      <div className="flex w-full max-w-[460px] flex-col items-start gap-4 rounded-[28px] border border-line2 bg-card p-8">
        <Logo />
        {children}
      </div>
    </div>
  );
}

function Logo({ small }: { small?: boolean }) {
  return (
    <div className="flex items-center gap-3">
      <div className={cx("flex items-center justify-center rounded-xl bg-lime text-ink", small ? "size-9" : "size-11")}>
        <Icon name="mic" size={small ? 20 : 24} />
      </div>
      <div className="flex flex-col leading-tight">
        <span className={cx("font-black tracking-[0.5px]", small ? "text-[19px]" : "text-[22px]")}>Mic chart</span>
        <span className="text-[12px] font-extrabold tracking-[1.2px] text-muted uppercase">StageMics</span>
      </div>
    </div>
  );
}

function SignIn({ fb }: { fb: Fb }) {
  const [err, setErr] = useState<string | null>(null);
  return (
    <Centered>
      <h1 className="text-[28px] leading-tight font-black">Who wears which pack, scene by scene</h1>
      <p className="font-extrabold text-muted">Sign in with the Google account the producer approved.</p>
      <button
        type="button"
        onClick={() => {
          setErr(null);
          signInWithPopup(fb.auth, new GoogleAuthProvider()).catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
        }}
        className="rounded-2xl bg-lime px-5 py-3 text-[16px] font-black text-ink"
      >
        Sign in with Google
      </button>
      {err && <p className="text-sm font-extrabold text-coral-text">{err}</p>}
      {fb.cfg.emu && <EmulatorSignIn fb={fb} onError={setErr} />}
    </Centered>
  );
}

/** The emulator takes a made-up Google account without the popup (local testing only). */
function EmulatorSignIn({ fb, onError }: { fb: Fb; onError: (e: string) => void }) {
  const [email, setEmail] = useState("");
  const go = () => {
    const e = email.trim().toLowerCase();
    if (!e.includes("@")) return;
    signInWithCredential(fb.auth, GoogleAuthProvider.credential(JSON.stringify({ sub: e, email: e, email_verified: true }))).catch((x: unknown) => onError(x instanceof Error ? x.message : String(x)));
  };
  return (
    <div className="flex w-full flex-col gap-2 rounded-2xl border-2 border-amber/40 bg-amber-bg p-3">
      <span className="text-xs font-extrabold text-amber-text">Firebase emulator ({fb.cfg.emu}): test accounts only.</span>
      <div className="flex gap-2">
        <input className="field h-10 min-w-0 flex-1 text-sm" placeholder="test@example.com" value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go()} aria-label="Test account e-mail" />
        <button type="button" onClick={go} className="rounded-xl bg-chip px-3 text-sm font-black">
          Test sign-in
        </button>
      </div>
    </div>
  );
}

interface Person {
  admin?: boolean;
  by?: string;
  at?: number;
}

/** Only people on the approved list get further (the rules enforce it; this only explains). */
function Gate({ fb, user }: { fb: Fb; user: User }) {
  const email = user.email ?? "";
  const me = useValue<Person>(fb.db, email ? `micchart/access/people/${emailKey(email)}` : null);
  if (me === undefined) return <Centered><p className="font-extrabold text-muted">Checking your access…</p></Centered>;
  if (!me || me instanceof Error || !user.emailVerified)
    return (
      <Centered>
        <h1 className="text-[28px] font-black">Not approved</h1>
        <p className="font-extrabold text-muted">
          <span className="text-text">{email || "This account"}</span> is not on the mic chart's list. Ask the producer to add it (Admin → People), then reload.
        </p>
        <button type="button" onClick={() => void signOut(fb.auth)} className="rounded-2xl bg-chip px-5 py-3 font-black">
          Use another account
        </button>
      </Centered>
    );
  return <Chart fb={fb} user={user} admin={me.admin === true} />;
}

// ---------------------------------------------------------------- the chart

type Tab = "scene" | "sheet" | "grid" | "packs" | "print" | "admin";
const TAB_LABEL: Record<Tab, string> = { scene: "Scene", sheet: "Sheet", grid: "Grid", packs: "Handovers", print: "Print", admin: "Admin" };

/** Every change the page makes. Packs and actor names are what StageMics pulls, so they stamp `edited`. */
interface Edit {
  pack: (scene: string, char: string, pack: number | null) => void;
  /** Several people's mics in one scene at once (a swap), as one write. */
  packs: (scene: string, changes: Record<string, number | null>) => void;
  note: (scene: string, char: string, text: string) => void;
  actor: (char: string, text: string) => void;
  act: (scene: string, text: string) => void;
}

function Chart({ fb, user, admin }: { fb: Fb; user: User; admin: boolean }) {
  const shows = useValue<Record<string, ChartData>>(fb.db, "micchart/shows");
  const [showId, setShowId] = useState<string | null>(() => hash().get("show") || servedShow || local.get(SHOW_KEY));
  // The grid is where the chart opens.
  const [tab, setTab] = useState<Tab>("grid");
  const [importing, setImporting] = useState(false);
  const list = shows && !(shows instanceof Error) ? Object.entries(shows).filter(([, v]) => v?.show) : [];
  const id = showId && list.some(([k]) => k === showId) ? showId : list.length === 1 ? list[0][0] : null;
  const raw = id && shows && !(shows instanceof Error) ? shows[id] : null;
  const data = useMemo(() => (raw ? normalize(raw) : null), [raw]);
  const pick = (k: string) => {
    setShowId(k);
    local.set(SHOW_KEY, k);
  };
  const go = (t: Tab) => setTab(t);
  const by = user.email ?? "someone";
  const live = useStageLive();
  const write = (patch: Record<string, unknown>) => void update(ref(fb.db, `micchart/shows/${id}`), patch).catch((e: unknown) => alert(e instanceof Error ? e.message : String(e)));
  const edited = () => ({ edited: { at: serverTimestamp(), by } });
  const edit: Edit = {
    pack: (sc, ch, p) => write({ [`assign/${sc}/${ch}`]: p, ...edited() }),
    packs: (sc, changes) => write({ ...Object.fromEntries(Object.entries(changes).map(([ch, p]) => [`assign/${sc}/${ch}`, p])), ...edited() }),
    note: (sc, ch, t) => write({ [`notes/${sc}/${ch}`]: t.trim().slice(0, 500) || null }),
    actor: (ch, t) => write({ [`actors/${ch}`]: t.trim().slice(0, 80), ...edited() }),
    act: (sc, t) => write({ [`acts/${sc}`]: t.trim().slice(0, 120) || null }),
  };
  const tabs: Tab[] = ["grid", "scene", "sheet", "packs", "print", ...(admin ? (["admin"] as Tab[]) : [])];

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="no-print flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-line px-6 py-4">
        <Logo small />
        {data && <span className="text-[17px] font-black text-soft">{data.show.name}</span>}
        <nav className="flex flex-wrap gap-1.5" aria-label="Views">
          {tabs.map((t) => (
            <button key={t} type="button" onClick={() => go(t)} aria-current={tab === t ? "page" : undefined} className={cx("rounded-full px-4 py-2 text-[14px] font-black", tab === t ? "bg-sel text-text" : "text-muted")}>
              {TAB_LABEL[t]}
            </button>
          ))}
        </nav>
        <span className="flex-1" />
        {data && (
          <button type="button" onClick={() => setImporting(true)} className="rounded-full bg-chip px-3.5 py-1.5 text-[13px] font-black text-soft">
            Import sheet…
          </button>
        )}
        {list.length > 1 && (
          <select className="field h-10 text-sm" value={id ?? ""} onChange={(e) => pick(e.target.value)} aria-label="Show">
            {!id && <option value="">Choose a show</option>}
            {list.map(([k, v]) => (
              <option key={k} value={k}>
                {v.show.name}
              </option>
            ))}
          </select>
        )}
        <span className="text-[13px] font-extrabold text-muted">{user.email}</span>
        <button type="button" onClick={() => void signOut(fb.auth)} className="rounded-full bg-chip px-3.5 py-1.5 text-[13px] font-black text-soft">
          Sign out
        </button>
      </header>
      {fb.cfg.emu && <div className="no-print bg-amber-bg px-6 py-1.5 text-[13px] font-extrabold text-amber-text">Firebase emulator ({fb.cfg.emu}): test data only.</div>}
      {tab === "admin" && admin ? (
        <AdminView fb={fb} user={user} />
      ) : shows === undefined ? (
        <Empty>Loading the chart…</Empty>
      ) : shows instanceof Error ? (
        <Empty>The database refused to show the chart: {shows.message}</Empty>
      ) : !data ? (
        <Empty>{list.length ? "Choose a show above." : "Nothing here yet: in StageMics, Settings → Backstage → Mic chart → Push."}</Empty>
      ) : tab === "grid" ? (
        <GridView data={data} edit={edit} live={live} />
      ) : tab === "packs" ? (
        <PacksView data={data} />
      ) : tab === "print" ? (
        <PrintView data={data} />
      ) : tab === "sheet" ? (
        <SheetView data={data} edit={edit} />
      ) : (
        <SceneView data={data} edit={edit} live={live} />
      )}
      {importing && data && id && <ImportDialog data={data} onClose={() => setImporting(false)} onImport={(patch) => update(ref(fb.db, `micchart/shows/${id}`), patch)} by={by} />}
      <AskDialog />
    </div>
  );
}

/** The database drops empty lists and objects: put them back. */
function normalize(v: ChartData): ChartData {
  const show = v.show;
  return { ...v, show: { ...show, scenes: (show.scenes ?? []).map((s) => ({ ...s, cast: s.cast ?? [] })), characters: show.characters ?? {}, micCount: show.micCount || 12 }, assign: v.assign ?? {}, actors: v.actors ?? {}, notes: v.notes ?? {}, acts: v.acts ?? {} };
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="p-10 text-[17px] font-extrabold text-muted">{children}</div>;
}

const charName = (d: ChartData, id: string) => d.show.characters[id]?.name ?? id;
const names = (d: ChartData, ids: string[]) => ids.map((i) => charName(d, i)).join(" & ");
/** "Scene 6 · The Betrothal" → "Scene 6"; "Prologue · The Promise" → "Prologue". */
const shortName = (sc: ChartScene | undefined) => (sc ? sc.name.split(" · ")[0] : "?");
const sceneOf = (d: ChartData, id: string) => d.show.scenes.find((s) => s.id === id);
const micLabel = (d: ChartData, n: number) => d.show.micLabels?.[n - 1] ?? "";
const noteOf = (d: ChartData, sc: string, ch: string) => d.notes?.[sc]?.[ch] ?? "";

function SyncLine({ data }: { data: ChartData }) {
  const unpulled = data.edited?.at && data.edited.at > Math.max(data.pulled?.at ?? 0, data.pushed?.at ?? 0);
  const stamp = (label: string, s: ChartStamp | null | undefined) => (s?.at ? <span>{label} {when(s.at)}{s.by ? ` · ${s.by}` : ""}</span> : null);
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] font-extrabold text-muted">
      {stamp("Pushed from StageMics", data.pushed)}
      {stamp("Pulled into StageMics", data.pulled)}
      {stamp("Last mic change", data.edited)}
      {unpulled ? <span className="rounded-full bg-amber-bg px-3 py-1 text-amber-text">Mic changes not pulled into StageMics yet</span> : data.edited?.at ? <span className="text-lime">StageMics has every mic change</span> : null}
    </div>
  );
}

/** A line of text saved when you leave it (or press Enter); follows the database while you are not typing in it. */
function EditLine({ value, onSave, placeholder, label, className }: { value: string; onSave: (v: string) => void; placeholder?: string; label: string; className?: string }) {
  const viewOnly = useContext(ViewOnly);
  const [v, setV] = useState(value);
  const [focus, setFocus] = useState(false);
  useEffect(() => {
    if (!focus) setV(value);
  }, [value, focus]);
  if (viewOnly) return value.trim() ? <span aria-label={label} className={cx("min-w-0 px-1.5 py-1 font-extrabold", className)}>{value}</span> : null;
  return (
    <input
      aria-label={label}
      value={v}
      placeholder={placeholder}
      onFocus={() => setFocus(true)}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        setFocus(false);
        if (v.trim() !== value.trim()) onSave(v);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") {
          setV(value);
          setTimeout(() => (e.target as HTMLInputElement).blur());
        }
      }}
      className={cx("min-w-0 rounded-lg border-2 border-transparent bg-transparent px-1.5 py-1 font-extrabold outline-none placeholder:text-ghost hover:border-line2 focus:border-lime focus:bg-well", className)}
    />
  );
}

/** Pick a mic (pack) for someone: a plain label over the native list, which says who else has each mic. */
function MicPicker({ data, sc, ch, edit, big }: { data: ChartData; sc: ChartScene; ch: string; edit: Edit; big?: boolean }) {
  const viewOnly = useContext(ViewOnly);
  const p = packOf(data.assign, sc.id, ch);
  const idx = data.show.scenes.findIndex((s) => s.id === sc.id);
  const prev = idx > 0 ? data.show.scenes[idx - 1] : null;
  const here = wearers(data, sc);
  const before = prev ? wearers(data, prev) : new Map<number, string[]>();
  const style = p ? { background: `${packColor(p)}22`, borderColor: packColor(p), color: packColor(p) } : { background: "var(--color-well)", borderColor: "var(--color-line2)", color: "var(--color-muted)" };
  return (
    <span className={cx("relative flex shrink-0 items-center justify-between rounded-xl border-2 font-black focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-lime", big ? "h-[68px] w-[104px] flex-col justify-center gap-0 px-2" : "h-9 w-[104px] px-2.5 text-[14px]")} style={style}>
      {big ? (
        <>
          <span className="text-[11px] tracking-[1.5px]">{p ? "MIC" : "NO"}</span>
          <span className="text-[30px] leading-none">{p ?? "—"}</span>
        </>
      ) : (
        <>
          {p ? `Mic ${p}` : "No mic"}
          {!viewOnly && <Icon name="down" size={14} />}
        </>
      )}
      {!viewOnly && <select aria-label={`Mic for ${charName(data, ch)} in ${sc.name}`} value={p ?? ""} onChange={(e) => edit.pack(sc.id, ch, e.target.value ? Number(e.target.value) : null)} className="absolute inset-0 cursor-pointer opacity-0">
        <option value="">No mic</option>
        {Array.from({ length: data.show.micCount }, (_, i) => i + 1).map((n) => {
          const other = (here.get(n) ?? []).filter((x) => x !== ch);
          const prevOther = (before.get(n) ?? []).filter((x) => x !== ch);
          const hint = other.length ? ` · on ${names(data, other)}` : prevOther.length ? ` · ${names(data, prevOther)} in ${shortName(prev!)}` : "";
          const lbl = micLabel(data, n);
          return (
            <option key={n} value={n}>
              {`Mic ${n}${lbl ? ` (${lbl})` : ""}${hint}`}
            </option>
          );
        })}
      </select>}
    </span>
  );
}

interface Line {
  tone: "bad" | "warn" | "ok" | "soft";
  text: string;
}
/** What to tell backstage about one person's mic in one scene, worked out from the chart. */
function linesFor(d: ChartData, sc: ChartScene, ch: string, issues: ChartIssue[]): Line[] {
  const out: Line[] = [];
  const m = packMoves(d, sc.id, ch);
  const star = (t: boolean) => (t ? " ***" : "");
  if (!m) {
    if (speaking(sc).includes(ch)) out.push({ tone: "bad", text: "No mic, but a cue makes them live" });
    else out.push({ tone: "soft", text: "No mic (no cue makes them live)" });
    return out;
  }
  for (const i of issues) if (i.kind === "same" && i.sceneId === sc.id && i.chars.includes(ch)) out.push({ tone: "bad", text: `Mic ${m.pack} is also on ${names(d, i.chars.filter((x) => x !== ch))} in this scene` });
  if (m.collect) out.push({ tone: m.collect.tight ? "warn" : "ok", text: `Mic ${m.pack} · collect from ${names(d, m.collect.chars)} (${shortName(sceneOf(d, m.collect.sceneId))})${star(m.collect.tight)}` });
  else if (m.keptFrom) out.push({ tone: "soft", text: `Mic ${m.pack} · already on from ${shortName(sceneOf(d, m.keptFrom.sceneId))}` });
  else out.push({ tone: "soft", text: `Mic ${m.pack} · first time it is used` });
  if (m.give) out.push({ tone: m.give.tight ? "warn" : "ok", text: `Mic ${m.pack} · give to ${names(d, m.give.chars)} (${shortName(sceneOf(d, m.give.sceneId))})${star(m.give.tight)}` });
  else if (m.keepsTo) out.push({ tone: "soft", text: `Keep · wears it again in ${shortName(sceneOf(d, m.keepsTo.sceneId))}${m.keepsTo.tight ? " (next scene)" : ""}` });
  else out.push({ tone: "soft", text: `Mic ${m.pack} · not used again` });
  return out;
}
const toneClass = (t: Line["tone"]) => (t === "bad" ? "text-coral-text" : t === "warn" ? "text-amber" : t === "ok" ? "text-soft" : "text-faint");

function IssueCounts({ issues, onPick }: { issues: ChartIssue[]; onPick?: (k: ChartIssue["kind"]) => void }) {
  const n = (k: ChartIssue["kind"]) => issues.filter((i) => i.kind === k).length;
  const pill = (k: ChartIssue["kind"], label: string, cls: string) => (
    <button type="button" onClick={() => onPick?.(k)} className={cx("rounded-full px-3.5 py-1.5 text-[13px] font-black", n(k) ? cls : "bg-card text-ghost")}>
      {n(k)} {label}
    </button>
  );
  return (
    <div className="flex flex-wrap gap-2">
      {pill("same", n("same") === 1 ? "mic shared in a scene" : "mics shared in a scene", "bg-coral-bg text-coral-text")}
      {pill("next", n("next") === 1 ? "swap with no time (***)" : "swaps with no time (***)", "bg-amber-bg text-amber-text")}
      {pill("nopack", "live without a mic", "bg-coral-bg text-coral-text")}
    </div>
  );
}

/** Scene ids each issue lands on (a quick swap shows on both scenes). */
function issueScenes(issues: ChartIssue[]) {
  const m = new Map<string, Set<ChartIssue["kind"]>>();
  const add = (id: string, k: ChartIssue["kind"]) => m.set(id, new Set([...(m.get(id) ?? []), k]));
  for (const i of issues) {
    if (i.kind === "next") {
      add(i.fromScene, "next");
      add(i.toScene, "next");
    } else add(i.sceneId, i.kind);
  }
  return m;
}

// ---------------------------------------------------------------- scene view (like the operator screen)

function SceneView({ data, edit, live, board }: { data: ChartData; edit: Edit; live: StageLive | null; board?: boolean }) {
  const issues = useMemo(() => chartIssues(data), [data]);
  const marks = useMemo(() => issueScenes(issues), [issues]);
  const scenes = data.show.scenes;
  const [sel, setSel] = useState<string | null>(() => local.get("micchart.scene"));
  const i = Math.max(0, scenes.findIndex((s) => s.id === sel));
  const sc = scenes[i];
  const choose = (id: string) => {
    setSel(id);
    local.set("micchart.scene", id);
  };
  // Follow the show: when StageMics makes another scene live, show that one (any scene can still be opened).
  const activeId = live?.active ?? null;
  useEffect(() => {
    if (activeId && scenes.some((s) => s.id === activeId)) choose(activeId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);
  const listRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (activeId) listRef.current?.querySelector(`[data-scene="${CSS.escape(activeId)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [activeId]);
  if (!sc) return <Empty>No scenes.</Empty>;
  const dot = (id: string) => {
    const k = marks.get(id);
    return k?.has("same") || k?.has("nopack") ? "#FF6B5E" : k?.has("next") ? "#FFB547" : null;
  };
  return (
    <main className="flex min-h-0 flex-1 flex-col md:flex-row">
      <aside ref={listRef} aria-label="Scenes" className="scroll-thin flex w-full touch-pan-y flex-col gap-1.5 overflow-y-auto overscroll-contain border-line px-3.5 py-5 max-h-[40dvh] md:max-h-[calc(100dvh-80px)] md:w-[320px] md:flex-none md:border-r">
        <div className="px-2.5 pb-2 text-[13px] font-extrabold tracking-[1.5px] text-muted">SCENES</div>
        {scenes.map((s) => {
          const isSel = s.id === sc.id;
          const isLive = s.id === live?.active;
          const cast = speaking(s)
            .map((id) => data.show.characters[id])
            .filter(Boolean);
          return (
            <Fragment key={s.id}>
              {data.acts?.[s.id] && <div className="px-3 pt-3 pb-1 text-[12px] font-extrabold tracking-[1.2px] text-muted uppercase">{data.acts[s.id]}</div>}
              <button
                type="button"
                data-scene={s.id}
                onClick={() => choose(s.id)}
                aria-current={isSel ? "true" : undefined}
                className={cx(
                  "flex min-h-16 w-full touch-manipulation items-center gap-3 rounded-2xl border-2 px-3 py-3 text-left transition-[background-color,transform] duration-100 select-none [-webkit-tap-highlight-color:transparent] active:scale-[0.985]",
                  isLive ? "border-lime bg-[#1E2A16]" : isSel ? "border-[#3A4256] bg-[#1C2130]" : "border-transparent hover:bg-[#12151D] active:bg-[#161A24]",
                )}
              >
                <span className={cx("inline-flex h-10 min-w-11 flex-none items-center justify-center rounded-xl px-2 text-[15px] font-black", isLive ? "bg-lime text-ink" : "bg-chip")}>{s.code}</span>
                <span className="flex min-w-0 flex-1 flex-col gap-[5px]">
                  <span className={cx("truncate text-base font-extrabold", isLive && "text-lime")}>{s.name}</span>
                  <span className="flex items-center gap-1">
                    {cast.slice(0, 5).map((c, k) => (
                      <span key={k} className="inline-flex size-6 items-center justify-center rounded-full text-[11px] font-black text-white" style={{ background: AVATAR_PALETTE[c.palette % AVATAR_PALETTE.length].bg }}>
                        {c.name[0]}
                      </span>
                    ))}
                    {cast.length > 5 && <span className="ml-[3px] text-xs font-black text-muted">+{cast.length - 5}</span>}
                    {!cast.length && <span className="text-xs font-extrabold text-ghost">no cast</span>}
                  </span>
                </span>
                {isLive && <span className="rounded-full bg-lime px-2.5 py-1 text-xs font-black text-ink">LIVE</span>}
                {s.id === live?.next && <span className="rounded-full bg-[#10303A] px-2.5 py-1 text-xs font-black text-[#8FE3F5]">NEXT</span>}
                {dot(s.id) && <span className="size-3 shrink-0 rounded-full" title="Mic clash or a handover with no time" style={{ background: dot(s.id)! }} />}
              </button>
            </Fragment>
          );
        })}
      </aside>
      <section className="flex min-w-0 flex-1 flex-col gap-4 px-5 md:max-h-[calc(100dvh-80px)] md:overflow-y-auto md:px-6 pt-5 pb-10">
        <SyncLine data={data} />
        <IssueCounts issues={issues} />
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" disabled={i === 0} onClick={() => choose(scenes[i - 1].id)} className="rounded-xl bg-chip p-2 disabled:opacity-30" aria-label="Previous scene">
            <Icon name="left" />
          </button>
          <div className="flex min-w-0 flex-1 flex-col">
            <EditLine label={`Act heading before ${sc.name}`} value={data.acts?.[sc.id] ?? ""} onSave={(t) => edit.act(sc.id, t)} placeholder="Act heading (optional)" className="w-[360px] max-w-full self-start text-[12px] tracking-[1.2px] text-muted uppercase" />
            <h1 className="text-[28px] leading-tight font-black">
              <span className="text-muted">{sc.code}</span> {sc.name}
            </h1>
          </div>
          <button type="button" disabled={i === scenes.length - 1} onClick={() => choose(scenes[i + 1].id)} className="rounded-xl bg-chip p-2 disabled:opacity-30" aria-label="Next scene">
            <Icon name="right" />
          </button>
        </div>
        {!sc.cast.length && <Empty>Nobody in this scene's cast.</Empty>}
        {board ? (
          <MicBoard key={sc.id} data={data} sc={sc} isLive={sc.id === live?.active} />
        ) : (
        <div className="grid items-start gap-3.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 340px), 1fr))" }}>
          {sc.cast.map((ch) => {
            const c = data.show.characters[ch];
            const lines = linesFor(data, sc, ch, issues);
            const worst = lines.some((l) => l.tone === "bad") ? "bad" : lines.some((l) => l.tone === "warn") ? "warn" : null;
            return (
              <article key={ch} aria-label={charName(data, ch)} className={cx("flex flex-col gap-2.5 rounded-[22px] border-2 bg-card p-3.5", worst === "bad" ? "border-coral/60" : worst === "warn" ? "border-amber/50" : "border-line")}>
                <div className="flex items-center gap-3">
                  {c && <Avatar c={c} size={52} photoBase={null} />}
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="line-clamp-2 text-[18px] leading-tight font-black">{c?.name ?? ch}</span>
                    <EditLine label={`Actor playing ${c?.name ?? ch}`} value={actorOf(data, ch)} onSave={(t) => edit.actor(ch, t)} placeholder="Actor" className="-ml-1.5 text-[14px] text-muted" />
                  </div>
                  <MicPicker data={data} sc={sc} ch={ch} edit={edit} big />
                </div>
                <div className="flex flex-col gap-0.5">
                  {lines.map((l, k) => (
                    <span key={k} className={cx("text-[13px] font-extrabold", toneClass(l.tone))}>
                      {l.text}
                    </span>
                  ))}
                </div>
                <EditLine label={`Note for ${c?.name ?? ch} in ${sc.name}`} value={noteOf(data, sc.id, ch)} onSave={(t) => edit.note(sc.id, ch, t)} placeholder="Note for backstage (e.g. Collect and change batteries)" className="-mx-1.5 text-[14px] text-dim" />
              </article>
            );
          })}
        </div>
        )}
      </section>
    </main>
  );
}

// ---------------------------------------------------------------- edit mode on the show network: the mic board

/**
 * One scene's mics as slots (the page served by StageMics, Edit). Drag someone onto another mic (whoever is on
 * it gets theirs: a swap), or onto "Take out of the scene". A tap picks someone up and a tap on a mic puts them
 * there, for when dragging is awkward. StageMics does the change (assign / scene.leave) and the feed shows it.
 */
function MicBoard({ data, sc, isLive }: { data: ChartData; sc: ChartScene; isLive: boolean }) {
  const mics = data.assign[sc.id] ?? {};
  const byMic = new Map<number, string[]>();
  for (const ch of sc.cast) {
    const n = mics[ch];
    if (n) byMic.set(n, [...(byMic.get(n) ?? []), ch]);
  }
  const noMic = sc.cast.filter((ch) => !mics[ch]);
  const [held, setHeld] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ ch: string; x: number; y: number; over: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const start = useRef<{ ch: string; x: number; y: number; id: number } | null>(null);

  const run = async (cmd: string, args: Record<string, unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await stageCmd(cmd, args);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const moveTo = (ch: string, n: number) => {
    setHeld(null);
    if (mics[ch] !== n) void run("assign", { scene: sc.id, character: ch, mic: n });
  };
  const takeOut = async (ch: string) => {
    setHeld(null);
    if (!(await ask(`Take ${charName(data, ch)} out of ${sc.code} ${sc.name}? They come off its cues too. Add them back from Build on the operator screen.`, { ok: "Take out of scene" }))) return;
    void run("scene.leave", { scene: sc.id, character: ch });
  };
  const drop = (ch: string, target: string | null) => {
    if (!target) return;
    if (target === "out") void takeOut(ch);
    else moveTo(ch, Number(target));
  };
  const targetAt = (x: number, y: number) => (document.elementFromPoint(x, y)?.closest("[data-drop]") as HTMLElement | null)?.dataset.drop ?? null;

  const chip = (ch: string) => {
    const c = data.show.characters[ch];
    const isHeld = held === ch;
    return (
      <span
        key={ch}
        role="button"
        tabIndex={0}
        aria-pressed={isHeld}
        aria-label={`${charName(data, ch)}: ${isHeld ? "picked up, tap a mic" : "drag to another mic, or tap to pick up"}`}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setHeld(isHeld ? null : ch))}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("[data-x]")) return;
          start.current = { ch, x: e.clientX, y: e.clientY, id: e.pointerId };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const st = start.current;
          if (!st || st.id !== e.pointerId) return;
          if (!drag && Math.hypot(e.clientX - st.x, e.clientY - st.y) < 8) return;
          setDrag({ ch, x: e.clientX, y: e.clientY, over: targetAt(e.clientX, e.clientY) });
        }}
        onPointerUp={(e) => {
          const st = start.current;
          start.current = null;
          if (!st || st.id !== e.pointerId) return;
          if (drag) {
            setDrag(null);
            drop(ch, targetAt(e.clientX, e.clientY));
          } else setHeld(isHeld ? null : ch);
        }}
        onPointerCancel={() => {
          start.current = null;
          setDrag(null);
        }}
        className={cx(
          "flex min-h-14 w-full cursor-grab touch-none items-center gap-2.5 rounded-2xl border-2 bg-card py-1.5 pr-1.5 pl-1.5 select-none [-webkit-tap-highlight-color:transparent]",
          isHeld ? "border-lime" : "border-line2",
          drag?.ch === ch && "opacity-40",
        )}
      >
        {c && <Avatar c={c} size={40} photoBase={null} />}
        <span className="min-w-0 flex-1 text-[15px] leading-tight font-black [overflow-wrap:anywhere]">{c?.name ?? ch}</span>
        <button type="button" data-x aria-label={`Take ${charName(data, ch)} out of this scene`} onClick={() => void takeOut(ch)} className="inline-flex size-9 flex-none items-center justify-center rounded-full text-ghost hover:bg-chip hover:text-coral-text">
          <Icon name="close" size={16} />
        </button>
      </span>
    );
  };

  const slots = Array.from({ length: data.show.micCount }, (_, k) => k + 1);
  const over = drag?.over ?? null;
  return (
    <div className="flex flex-col gap-3.5">
      <p className="text-[14px] font-extrabold text-muted">
        Drag someone onto another mic (whoever is on it gets theirs), or tap them and then tap a mic.{isLive ? " This scene is live: mic changes reach the desk straight away." : ""}
      </p>
      {err && <p role="alert" className="rounded-2xl bg-coral-bg px-4 py-3 text-[14px] font-black text-coral-text">{err}</p>}
      <div className={cx("grid gap-2.5", busy && "opacity-70")} style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 220px), 1fr))" }}>
        {slots.map((n) => {
          const who = byMic.get(n) ?? [];
          const hot = over === String(n);
          return (
            <div
              key={n}
              data-drop={n}
              onClick={(e) => held && !(e.target as HTMLElement).closest("[role=button]") && moveTo(held, n)}
              className={cx(
                "flex min-h-[92px] flex-col gap-1.5 rounded-[20px] border-2 p-2",
                hot ? "border-lime bg-[#1E2A16]" : who.length > 1 ? "border-coral/60 bg-well" : held ? "border-dashed border-[#3A4256] bg-well" : "border-line bg-well",
                held && "cursor-pointer",
              )}
            >
              <span className="flex items-center gap-2 px-1 text-[12px] font-black tracking-[1px] text-muted">
                <span className="inline-flex h-6 min-w-8 items-center justify-center rounded-md px-1 text-[13px] font-black text-ink" style={{ background: packColor(n) }}>{n}</span>
                {data.show.micLabels?.[n - 1] || `MIC ${n}`}
                {who.length > 1 && <span className="text-coral-text">· two people</span>}
              </span>
              {who.map(chip)}
              {!who.length && <span className="px-1 py-2 text-[13px] font-extrabold text-ghost">{held ? `Put ${charName(data, held)} here` : "free"}</span>}
            </div>
          );
        })}
      </div>
      {noMic.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-extrabold tracking-[1.2px] text-muted">IN THE SCENE, NO MIC</span>
          <div className="grid gap-2.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 220px), 1fr))" }}>
            {noMic.map(chip)}
          </div>
        </div>
      )}
      <div
        data-drop="out"
        onClick={() => held && void takeOut(held)}
        className={cx(
          "flex min-h-16 items-center justify-center gap-2 rounded-[20px] border-2 border-dashed px-4 text-[15px] font-black",
          over === "out" ? "border-coral bg-coral-bg text-coral-text" : drag || held ? "border-coral/60 text-coral-text" : "border-[#3A4256] text-ghost",
        )}
      >
        <Icon name="trash" size={18} />
        {held ? `Take ${charName(data, held)} out of the scene` : "Drop here to take someone out of the scene"}
      </div>
      {drag && (
        <div className="pointer-events-none fixed z-50 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-lime bg-card px-4 py-2 text-[15px] font-black shadow-2xl" style={{ left: drag.x, top: drag.y }}>
          {charName(data, drag.ch)}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- sheet view (the spreadsheet's columns)

/** Scene | Actor | Character | Mic | Collect from | Give to | Note, grouped by act. Editable unless `print`. */
function SheetTable({ data, edit, print }: { data: ChartData; edit?: Edit; print?: boolean }) {
  const issues = useMemo(() => chartIssues(data), [data]);
  const head = print ? "border-b-2 border-[#111] text-left" : "border-b border-line2 text-left text-muted";
  const cell = print ? "py-1 pr-2 align-top" : "px-2 py-1.5 align-top";
  const short = (m: PackMove | null) => (m ? `${names(data, m.chars)} (${shortName(sceneOf(data, m.sceneId))})${m.tight ? " ***" : ""}` : "");
  return (
    <table className={cx("w-full border-collapse", print ? "text-[11px]" : "text-[14px]")}>
      <thead>
        <tr className={head}>
          {["Scene", "Actor", "Character", "Mic", "Collect from", "Give to", "Note"].map((h) => (
            <th key={h} className={cx(cell, "font-black")}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.show.scenes.map((sc) => {
          const rows = sc.cast.length ? sc.cast : [null];
          return (
            <Fragment key={sc.id}>
              {data.acts?.[sc.id] && (
                <tr>
                  <td colSpan={7} className={cx(print ? "pt-3 pb-1 text-[13px] font-black" : "px-2 pt-5 pb-1.5 text-[13px] font-extrabold tracking-[1.2px] text-lime uppercase")}>
                    {data.acts[sc.id]}
                  </td>
                </tr>
              )}
              {rows.map((ch, k) => {
                const m = ch ? packMoves(data, sc.id, ch) : null;
                const same = !!ch && issues.some((x) => x.kind === "same" && x.sceneId === sc.id && x.chars.includes(ch));
                const live = !!ch && !m && speaking(sc).includes(ch);
                const tight = !!m && (!!m.collect?.tight || !!m.give?.tight);
                const tint = print ? "" : same || live ? "bg-coral-bg" : tight ? "bg-amber-bg/60" : "";
                return (
                  <tr key={ch ?? "none"} className={cx(print ? "border-b border-[#bbb]" : "border-b border-line", k === rows.length - 1 && (print ? "border-[#111]" : "border-line2"), tint)}>
                    {k === 0 && (
                      <td rowSpan={rows.length} className={cx(cell, "font-black", print ? "" : "w-[150px]")}>
                        {sc.name}
                      </td>
                    )}
                    {ch ? (
                      <>
                        <td className={cell}>{edit ? <EditLine label={`Actor playing ${charName(data, ch)}`} value={actorOf(data, ch)} onSave={(t) => edit.actor(ch, t)} placeholder="—" className="w-full" /> : actorOf(data, ch)}</td>
                        <td className={cx(cell, "font-extrabold")}>{charName(data, ch)}</td>
                        <td className={cell}>{edit ? <MicPicker data={data} sc={sc} ch={ch} edit={edit} /> : m ? m.pack : live ? "NONE" : ""}</td>
                        <td className={cx(cell, !print && m?.collect?.tight && "text-amber")}>{short(m?.collect ?? null) || (m?.keptFrom ? "keep" : "")}</td>
                        <td className={cx(cell, !print && m?.give?.tight && "text-amber")}>{short(m?.give ?? null) || (m?.keepsTo ? "keep" : m ? "collect" : "")}</td>
                        <td className={cell}>{edit ? <EditLine label={`Note for ${charName(data, ch)} in ${sc.name}`} value={noteOf(data, sc.id, ch)} onSave={(t) => edit.note(sc.id, ch, t)} placeholder="" className="w-full min-w-[300px]" /> : noteOf(data, sc.id, ch)}</td>
                      </>
                    ) : (
                      <td colSpan={6} className={cx(cell, "text-ghost")}>
                        nobody
                      </td>
                    )}
                  </tr>
                );
              })}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

function SheetView({ data, edit }: { data: ChartData; edit: Edit }) {
  const issues = useMemo(() => chartIssues(data), [data]);
  return (
    <main className="flex flex-col gap-4 px-6 pt-5 pb-10">
      <SyncLine data={data} />
      <IssueCounts issues={issues} />
      <p className="text-[13px] font-extrabold text-muted">Collect from / Give to come from the chart: who has the mic in the scene before and after. *** = the very next scene, no time to swap. Mic N is the desk's Drama N pack for 1–12.</p>
      <div className="scroll-thin overflow-x-auto rounded-[20px] border border-line bg-card p-2">
        <SheetTable data={data} edit={edit} />
      </div>
    </main>
  );
}

// ---------------------------------------------------------------- packs view

function PacksView({ data }: { data: ChartData }) {
  const issues = useMemo(() => chartIssues(data), [data]);
  const scenes = data.show.scenes;
  const packs = Array.from({ length: data.show.micCount }, (_, i) => i + 1);
  const code = (id: string) => scenes.find((s) => s.id === id)?.code ?? "?";
  return (
    <main className="flex flex-col gap-6 px-6 pt-5 pb-10">
      <SyncLine data={data} />
      <IssueCounts issues={issues} />
      <section className="flex flex-col gap-3">
        <h2 className="text-[13px] font-extrabold tracking-[1.5px] text-muted uppercase">Handovers, mic by mic (mic N = Drama N pack for 1–12)</h2>
        <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 520px), 1fr))" }}>
          {packs.map((p) => {
            const runs = packTimeline(data, p);
            return (
              <div key={p} className="flex items-start gap-3 rounded-[20px] border border-line bg-card p-3.5">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-xl text-[17px] font-black text-ink" style={{ background: packColor(p) }}>
                  {p}
                </span>
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                  {!runs.length && <span className="text-[14px] font-extrabold text-ghost">Not used</span>}
                  {runs.map((r, i) => {
                    const prev = runs[i - 1];
                    const tight = prev && scenes.findIndex((s) => s.id === r.scenes[0]) - scenes.findIndex((s) => s.id === prev.scenes[prev.scenes.length - 1]) === 1;
                    const clash = r.chars.length > 1;
                    return (
                      <Fragment key={i}>
                        {i > 0 && <span className={cx("text-[13px] font-black", tight ? "text-amber" : "text-ghost")} title={tight ? "No scene in between to swap" : undefined}>{tight ? "⏱→" : "→"}</span>}
                        <span className={cx("rounded-xl px-2.5 py-1 text-[14px] font-extrabold", clash ? "bg-coral-bg text-coral-text" : tight ? "bg-amber-bg text-amber-text" : "bg-chip text-soft")}>
                          {names(data, r.chars)} <span className="font-black text-muted">{r.scenes.length > 1 ? `${code(r.scenes[0])}–${code(r.scenes[r.scenes.length - 1])}` : code(r.scenes[0])}</span>
                        </span>
                      </Fragment>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </main>
  );
}

// ---------------------------------------------------------------- grid view (mics down, scenes across)

/** One colour per character, the same in every scene, so a mic's runs and handovers stand out. */
function charColors(d: ChartData) {
  const order: string[] = [];
  for (const sc of d.show.scenes) for (const id of sc.cast) if (!order.includes(id)) order.push(id);
  // Golden-angle hues: neighbours in the running order get far-apart colours.
  return new Map(order.map((id, i) => [id, (i * 137.508) % 360]));
}

type GridMenu = { x: number; y: number; sceneId: string; pack: number; charId?: string };

function GridView({ data, edit, live }: { data: ChartData; edit: Edit; live: StageLive | null }) {
  const viewOnly = useContext(ViewOnly);
  const issues = useMemo(() => chartIssues(data), [data]);
  const hue = useMemo(() => charColors(data), [data]);
  const [photos, setPhotos] = useState(() => local.get("micchart.gridPhotos") === "1");
  const [menu, setMenu] = useState<GridMenu | null>(null);
  /** A name being dragged (pointer events, so it works with a mouse, a pen or a finger). */
  const [drag, setDrag] = useState<{ sceneId: string; charId: string; x: number; y: number; moved: boolean } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const overRef = useRef(over);
  overRef.current = over;
  const [hint, setHint] = useState<string | null>(null);
  const scenes = data.show.scenes;
  const sameAt = new Set(issues.flatMap((i) => (i.kind === "same" ? [`${i.pack}|${i.sceneId}`] : [])));
  const nextAt = new Set(issues.flatMap((i) => (i.kind === "next" ? [`${i.pack}|${i.toScene}`, `${i.pack}|${i.fromScene}`] : [])));
  const packs = Array.from({ length: data.show.micCount }, (_, i) => i + 1);

  /** Put someone on a mic in a scene. Whoever had that mic there takes their old one (or none), like a swap backstage. */
  const put = (sceneId: string, charId: string, pack: number | null) => {
    const sc = sceneOf(data, sceneId);
    if (!sc) return;
    const old = packOf(data.assign, sceneId, charId);
    if (old === pack) return;
    const changes: Record<string, number | null> = { [charId]: pack };
    if (pack != null) for (const other of wearers(data, sc).get(pack) ?? []) if (other !== charId) changes[other] = old;
    edit.packs(sceneId, changes);
  };
  const say = (t: string) => {
    setHint(t);
    setTimeout(() => setHint((h) => (h === t ? null : h)), 4000);
  };
  const canDrop = (sceneId: string) => !!drag && !!sceneOf(data, sceneId)?.cast.includes(drag.charId);
  const open = (e: { clientX: number; clientY: number; stopPropagation: () => void }, m: Omit<GridMenu, "x" | "y">) => {
    e.stopPropagation();
    setMenu({ ...m, x: Math.min(e.clientX, window.innerWidth - 300), y: Math.min(e.clientY, window.innerHeight - 380) });
  };
  const latest = useRef({ data, put, open, say });
  latest.current = { data, put, open, say };
  // Follow the pointer while a name is held: past 5 px it is a drag; letting go on a square drops it there,
  // letting go without moving is a click (the name's menu).
  useEffect(() => {
    if (!drag) return;
    const move = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const moved = d.moved || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5;
      setDrag({ ...d, x: moved ? e.clientX : d.x, y: moved ? e.clientY : d.y, moved });
      if (moved) {
        const cell = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-cell]");
        setOver(cell?.dataset.cell ?? null);
      }
    };
    const up = (e: PointerEvent) => {
      const { data, put, open, say } = latest.current;
      const d = dragRef.current;
      const target = overRef.current;
      setDrag(null);
      setOver(null);
      if (!d) return;
      if (!d.moved) return open(e, { sceneId: d.sceneId, pack: packOf(data.assign, d.sceneId, d.charId) ?? 0, charId: d.charId });
      if (!target) return;
      const [pack, sceneId] = target.split("|");
      if (!sceneOf(data, sceneId)?.cast.includes(d.charId)) return say(`${charName(data, d.charId)} is not in ${sceneOf(data, sceneId)?.name ?? "that scene"}'s cast.`);
      put(sceneId, d.charId, Number(pack));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    // Only (re)attach when a drag starts or ends; the latest state is read through the refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!drag]);

  return (
    <main className="flex min-h-0 flex-1 flex-col gap-4 px-6 pt-5 pb-6">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <h1 className="text-[24px] font-black">Mics down, scenes across</h1>
        <IssueCounts issues={issues} />
        <span className="flex-1" />
        <label className="flex items-center gap-2 text-[14px] font-extrabold">
          <input
            type="checkbox"
            className="size-5 accent-[#B8F25C]"
            checked={photos}
            onChange={(e) => {
              setPhotos(e.target.checked);
              local.set("micchart.gridPhotos", e.target.checked ? "1" : "0");
            }}
          />
          Show photos
        </label>
      </div>
      {viewOnly ? (
        <p className="text-[13px] font-extrabold text-muted">Who wears which mic in each scene, as StageMics has it now. Red ring: two people on one mic; amber (***): the mic changes hands with the very next scene.</p>
      ) : (
      <p className="text-[13px] font-extrabold text-muted">
        Click a square to put someone from that scene's cast on that mic. Drag a name to another mic (whoever had it takes theirs), or click a name to change or take off their mic. Each character keeps one colour; red ring: two people on one mic; amber (***): the mic changes hands with the very next scene.
      </p>
      )}
      {hint && <p className="rounded-xl bg-amber-bg px-3 py-2 text-[13px] font-extrabold text-amber-text">{hint}</p>}
      <div className="scroll-thin min-h-0 flex-1 overflow-auto rounded-[20px] border border-line bg-card" onScroll={() => setMenu(null)}>
        <table className="border-separate border-spacing-0 text-[13px]">
          <thead>
            <tr>
              <th className="sticky top-0 left-0 z-30 bg-card px-3 py-2 text-left font-black text-muted">Mic</th>
              {scenes.map((s) => (
                <th key={s.id} title={s.name} className={cx("sticky top-0 z-20 min-w-[120px] border-l px-2 py-2 text-left align-bottom", live?.active === s.id ? "border-lime bg-[#22301A] shadow-[inset_0_-3px_0_#B8F25C]" : "border-line bg-card")}>
                  <span className="flex items-center gap-1.5 text-[15px] font-black whitespace-nowrap">
                    {shortName(s)}
                    {live?.active === s.id && <span className="rounded-full bg-lime px-2 py-0.5 text-[10px] font-black text-ink">LIVE</span>}
                    {live?.next === s.id && <span className="rounded-full bg-[#10303A] px-2 py-0.5 text-[10px] font-black text-[#8FE3F5]">NEXT</span>}
                  </span>
                  <span className="block max-w-[140px] truncate text-[11px] font-extrabold text-muted">{s.name.split(" · ").slice(1).join(" · ") || " "}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {packs.map((p) => (
              <tr key={p}>
                <th className="sticky left-0 z-10 border-t border-line bg-card px-3 py-1.5 text-left">
                  <span className="flex items-center gap-2">
                    <span className="inline-flex size-8 items-center justify-center rounded-lg text-[14px] font-black text-ink" style={{ background: packColor(p) }}>
                      {p}
                    </span>
                    {micLabel(data, p) && !micLabel(data, p).startsWith("desk input") && <span className="max-w-[90px] truncate text-[11px] font-extrabold text-muted">{micLabel(data, p)}</span>}
                  </span>
                </th>
                {scenes.map((s) => {
                  const w = wearers(data, s).get(p) ?? [];
                  const k = `${p}|${s.id}`;
                  const ring = sameAt.has(k) ? "#FF6B5E" : nextAt.has(k) ? "#FFB547" : null;
                  const target = over === k && drag;
                  return (
                    <td
                      key={s.id}
                      onClick={viewOnly ? undefined : (e) => (s.cast.length ? open(e, { sceneId: s.id, pack: p }) : say(`Nobody is in ${s.name}'s cast.`))}
                      data-cell={k}
                      className={cx("group h-[44px] border-t border-l border-line p-1 align-top", !viewOnly && "cursor-pointer hover:bg-raise", target && drag.moved && (canDrop(s.id) ? "bg-lime-card outline-2 -outline-offset-2 outline-lime" : "bg-coral-bg"))}
                    >
                      <div className="flex flex-col gap-1">
                        {w.map((c) => {
                          const h = hue.get(c) ?? 0;
                          const ch = data.show.characters[c];
                          return (
                            <button
                              type="button"
                              key={c}
                              onPointerDown={(e) => {
                                if (viewOnly || e.button !== 0) return;
                                e.preventDefault();
                                e.stopPropagation();
                                setMenu(null);
                                setDrag({ sceneId: s.id, charId: c, x: e.clientX, y: e.clientY, moved: false });
                              }}
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => {
                                if (viewOnly || (e.key !== "Enter" && e.key !== " ")) return;
                                e.preventDefault();
                                const r = (e.target as HTMLElement).getBoundingClientRect();
                                open({ clientX: r.left, clientY: r.bottom, stopPropagation: () => e.stopPropagation() }, { sceneId: s.id, pack: p, charId: c });
                              }}
                              title={`${charName(data, c)}${actorOf(data, c) ? ` · ${actorOf(data, c)}` : ""} · ${s.name}`}
                              className={cx("flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-left font-extrabold leading-tight select-none", !viewOnly && "cursor-grab touch-none active:cursor-grabbing", drag?.moved && drag.charId === c && drag.sceneId === s.id && "opacity-40")}
                              style={{ background: `hsl(${h} 55% 22%)`, color: `hsl(${h} 90% 86%)`, borderLeft: `4px solid hsl(${h} 75% 60%)`, boxShadow: ring ? `inset 0 0 0 2px ${ring}` : undefined }}
                            >
                              {photos && ch && <Avatar c={ch} size={26} photoBase={null} />}
                              <span className="min-w-0">
                                {charName(data, c)}
                                {nextAt.has(k) && <span className="ml-1 text-amber">***</span>}
                              </span>
                            </button>
                          );
                        })}
                        {!viewOnly && !w.length && s.cast.length > 0 && <span className="hidden py-1 text-center text-[15px] font-black text-ghost group-hover:block">+</span>}
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {menu && <GridMenuPopup data={data} menu={menu} put={put} onClose={() => setMenu(null)} />}
      {drag?.moved && (
        <div className="pointer-events-none fixed z-50 rounded-lg px-2 py-1 text-[13px] font-extrabold shadow-[0_8px_24px_rgba(0,0,0,0.6)]" style={{ left: drag.x + 10, top: drag.y + 10, background: `hsl(${hue.get(drag.charId) ?? 0} 55% 30%)`, color: `hsl(${hue.get(drag.charId) ?? 0} 90% 90%)` }}>
          {charName(data, drag.charId)}
        </div>
      )}
    </main>
  );
}

/** The menu for one square (who to put on this mic) or one name (which mic, or none). */
function GridMenuPopup({ data, menu, put, onClose }: { data: ChartData; menu: GridMenu; put: (sceneId: string, charId: string, pack: number | null) => void; onClose: () => void }) {
  const sc = sceneOf(data, menu.sceneId);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    const down = () => onClose();
    window.addEventListener("keydown", key);
    window.addEventListener("mousedown", down);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("mousedown", down);
    };
  }, [onClose]);
  if (!sc) return null;
  const here = wearers(data, sc);
  const pick = (charId: string, pack: number | null) => {
    put(sc.id, charId, pack);
    onClose();
  };
  const item = "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[14px] font-extrabold hover:bg-sel";
  return (
    <div
      role="menu"
      className="scroll-thin fixed z-50 flex max-h-[380px] w-[280px] flex-col gap-0.5 overflow-y-auto rounded-2xl border border-line2 bg-card p-2 shadow-[0_12px_40px_rgba(0,0,0,0.6)]"
      style={{ left: menu.x, top: menu.y }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {menu.charId ? (
        <>
          <div className="px-2.5 pt-1 pb-1.5 text-[13px] font-black text-muted">
            {charName(data, menu.charId)} · {shortName(sc)}
          </div>
          {Array.from({ length: data.show.micCount }, (_, i) => i + 1).map((n) => {
            const other = (here.get(n) ?? []).filter((x) => x !== menu.charId);
            return (
              <button key={n} type="button" role="menuitem" onClick={() => pick(menu.charId!, n)} className={cx(item, n === menu.pack && "bg-sel")}>
                <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-[12px] font-black text-ink" style={{ background: packColor(n) }}>
                  {n}
                </span>
                <span className="min-w-0 flex-1 truncate">Mic {n}</span>
                {n === menu.pack ? <Icon name="check" size={16} /> : other.length ? <span className="truncate text-[12px] text-muted">swap with {names(data, other)}</span> : null}
              </button>
            );
          })}
          <div className="my-1 border-t border-line" />
          <button type="button" role="menuitem" onClick={() => pick(menu.charId!, null)} className={cx(item, "text-coral-text")}>
            <Icon name="micOff" size={18} />
            Take the mic off (no mic)
          </button>
        </>
      ) : (
        <>
          <div className="px-2.5 pt-1 pb-1.5 text-[13px] font-black text-muted">
            Who wears mic {menu.pack} in {shortName(sc)}?
          </div>
          {sc.cast
            .filter((c) => !(here.get(menu.pack) ?? []).includes(c))
            .sort((a, b) => (packOf(data.assign, sc.id, a) == null ? 0 : 1) - (packOf(data.assign, sc.id, b) == null ? 0 : 1) || charName(data, a).localeCompare(charName(data, b)))
            .map((c) => {
              const now = packOf(data.assign, sc.id, c);
              const ch = data.show.characters[c];
              return (
                <button key={c} type="button" role="menuitem" onClick={() => pick(c, menu.pack)} className={item}>
                  {ch && <Avatar c={ch} size={24} photoBase={null} />}
                  <span className="min-w-0 flex-1 truncate">{charName(data, c)}</span>
                  <span className="text-[12px] text-muted">{now == null ? "no mic" : `now mic ${now}`}</span>
                </button>
              );
            })}
          {sc.cast.every((c) => (here.get(menu.pack) ?? []).includes(c)) && <span className="px-2.5 py-1.5 text-[13px] font-extrabold text-ghost">Everyone in this scene is on it already.</span>}
          <span className="px-2.5 pt-1 text-[12px] font-extrabold text-ghost">Characters come from StageMics: add them to the scene's cast there, then push.</span>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- print view

function PrintView({ data }: { data: ChartData }) {
  const issues = useMemo(() => chartIssues(data), [data]);
  const scenes = data.show.scenes;
  const packs = Array.from({ length: data.show.micCount }, (_, i) => i + 1);
  const code = (id: string) => shortName(sceneOf(data, id));
  const problems = issues.filter((i) => i.kind === "same" || i.kind === "nopack");
  return (
    <main className="flex flex-col gap-4 px-6 pt-5 pb-10">
      <div className="no-print flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => window.print()} className="rounded-2xl bg-lime px-5 py-3 font-black text-ink">
          Print
        </button>
        <span className="text-[14px] font-extrabold text-muted">The sheet for backstage: every scene with actor, character, mic, where the mic comes from and goes to, and the notes; then each mic's handovers.</span>
      </div>
      <div className="print-sheet rounded-[20px] bg-white p-6 text-[#111]">
        <div className="flex items-baseline justify-between gap-4 border-b-2 border-[#111] pb-2">
          <h1 className="text-[20px] font-black">{data.show.name}: mic chart</h1>
          <span className="text-[11px] font-bold">Printed {when(Date.now())} · *** = next scene, no time to swap</span>
        </div>
        {problems.length > 0 && (
          <p className="mt-2 text-[11px] font-bold">
            ⚠ To sort out: {problems.map((i) => (i.kind === "same" ? `mic ${i.pack} twice in ${code(i.sceneId)}` : i.kind === "nopack" ? `${charName(data, i.char)} has no mic in ${code(i.sceneId)}` : "")).join("; ")}
          </p>
        )}
        <div className="mt-2">
          <SheetTable data={data} print />
        </div>
        <h2 className="mt-5 text-[14px] font-black">Handovers, mic by mic</h2>
        <div className="mt-1 columns-2 gap-6 text-[11px]">
          {packs.map((p) => {
            const runs = packTimeline(data, p);
            const lbl = micLabel(data, p);
            return (
              <p key={p} className="mb-1 break-inside-avoid">
                <b>
                  Mic {p}
                  {lbl ? ` (${lbl})` : ""}:
                </b>{" "}
                {runs.length ? runs.map((r) => `${names(data, r.chars)} (${r.scenes.length > 1 ? `${code(r.scenes[0])}–${code(r.scenes[r.scenes.length - 1])}` : code(r.scenes[0])})`).join(" → ") : "not used"}
              </p>
            );
          })}
        </div>
        {scenes.length === 0 && <p>No scenes.</p>}
      </div>
    </main>
  );
}

// ---------------------------------------------------------------- import from the producer's spreadsheet

/**
 * Brings the sheet's actor names, notes and act headings into the chart (packs stay as StageMics pushed them;
 * differences are only listed). Rows it cannot place are listed with a picker instead of being guessed.
 */
function ImportDialog({ data, onClose, onImport, by }: { data: ChartData; onClose: () => void; onImport: (patch: Record<string, unknown>) => Promise<void>; by: string }) {
  const [rows, setRows] = useState<SheetRow[] | null>(null);
  const [from, setFrom] = useState("");
  const [paste, setPaste] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [use, setUse] = useState({ actors: true, notes: true, acts: true });
  /** Manual matches for rows that did not match: row index → "sceneId|charId" ("|charId" = actor only). */
  const [manual, setManual] = useState<Record<number, string>>({});
  const plan = useMemo(() => (rows ? planImport(data, rows) : null), [rows, data]);

  const readFile = async (f: File) => {
    setErr(null);
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const tabs = await xlsxSheetNames(bytes);
      const tab = tabs.find((t) => /mic/i.test(t)) ?? tabs[0];
      setRows(sheetRows(await readXlsxSheet(bytes, tab)));
      setFrom(`${f.name}, tab “${tab}”`);
      setManual({});
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  const readPaste = () => {
    setRows(sheetRows(paste.split(/\r?\n/).map((l) => l.split("\t"))));
    setFrom("pasted rows");
    setManual({});
  };

  // What the import would write, with manual matches folded in.
  const placed = plan
    ? plan.matches.flatMap((m) => {
        if (m.charId) return [{ row: m.row, sceneId: m.sceneId as string | null, charId: m.charId }];
        const pick = manual[m.index];
        if (!pick) return [];
        const [sceneId, charId] = pick.split("|");
        return [{ row: m.row, sceneId: sceneId || null, charId }];
      })
    : [];
  const patch: Record<string, unknown> = {};
  let nActors = 0;
  let nNotes = 0;
  let nReplace = 0;
  let nActs = 0;
  for (const p of placed) {
    if (use.actors && p.row.actor && p.row.actor !== actorOf(data, p.charId) && patch[`actors/${p.charId}`] === undefined) {
      patch[`actors/${p.charId}`] = p.row.actor.slice(0, 80);
      nActors++;
    }
    if (use.notes && p.sceneId && p.row.note && p.row.note !== noteOf(data, p.sceneId, p.charId)) {
      if (noteOf(data, p.sceneId, p.charId)) nReplace++;
      patch[`notes/${p.sceneId}/${p.charId}`] = p.row.note.slice(0, 500);
      nNotes++;
    }
  }
  if (use.acts && plan) for (const [sc, t] of Object.entries(plan.acts)) if (data.acts?.[sc] !== t) {
    patch[`acts/${sc}`] = t.slice(0, 120);
    nActs++;
  }
  if (nActors) patch.edited = { at: serverTimestamp(), by };
  // Rows worth a person's look: they carry a pack, an actor or a note. The rest are V.O. and crowds.
  const open = plan ? plan.matches.filter((m) => !m.charId && (m.row.pack != null || m.row.actor || m.row.note)) : [];
  const quiet = plan ? plan.matches.filter((m) => !m.charId && !(m.row.pack != null || m.row.actor || m.row.note)) : [];
  const allChars = Object.entries(data.show.characters).sort((a, b) => a[1].name.localeCompare(b[1].name));

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-[rgba(5,7,10,0.72)] p-4 sm:p-8" onClick={onClose}>
      <div role="dialog" aria-label="Import from the spreadsheet" className="flex w-full max-w-[900px] flex-col gap-4 rounded-[28px] border border-line2 bg-card p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3">
          <h2 className="flex-1 text-[24px] font-black">Import from the spreadsheet</h2>
          <button type="button" onClick={onClose} className="rounded-xl bg-chip p-2" aria-label="Close">
            <Icon name="close" />
          </button>
        </div>
        <p className="text-[14px] font-extrabold text-muted">
          Columns Scene | Actor | Character | Pack | Note (the “Mic Chart” tab). It brings in the <b className="text-text">actor names</b>, the <b className="text-text">notes</b> and the act headings. Mics stay as StageMics has them; differences are listed below.
        </p>
        {!rows && (
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-[14px] font-extrabold">
              An .xlsx file
              <input type="file" accept=".xlsx" onChange={(e) => e.target.files?.[0] && void readFile(e.target.files[0])} className="text-sm" />
            </label>
            <span className="text-[13px] font-extrabold text-muted">or paste the rows (copied from Excel or Google Sheets):</span>
            <textarea className="field h-32 py-2 text-sm" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"Scene 1\tSegun\tJoseph\t12\tKeep"} />
            <button type="button" disabled={!paste.trim()} onClick={readPaste} className="self-start rounded-xl bg-chip px-4 py-2.5 font-black disabled:opacity-40">
              Read the pasted rows
            </button>
          </div>
        )}
        {err && <p className="text-[14px] font-extrabold text-coral-text">{err}</p>}
        {plan && rows && (
          <>
            <p className="text-[14px] font-extrabold">
              {rows.length} rows from {from}: {plan.matches.filter((m) => m.charId).length} matched a cast member.
            </p>
            <div className="flex flex-wrap gap-4 text-[14px] font-extrabold">
              {(["actors", "notes", "acts"] as const).map((k) => (
                <label key={k} className="flex items-center gap-2">
                  <input type="checkbox" className="size-5 accent-[#B8F25C]" checked={use[k]} onChange={(e) => setUse({ ...use, [k]: e.target.checked })} />
                  {k === "actors" ? `${nActors} actor names` : k === "notes" ? `${nNotes} notes${nReplace ? ` (${nReplace} replace a note)` : ""}` : `${nActs} act headings`}
                </label>
              ))}
            </div>
            {open.length > 0 && (
              <section className="flex flex-col gap-2">
                <h3 className="text-[15px] font-black text-amber">Not matched ({open.length}): pick who they are, or leave them out</h3>
                <ul className="flex flex-col gap-1.5">
                  {open.map((m) => {
                    const sc = m.sceneId ? sceneOf(data, m.sceneId) : undefined;
                    return (
                      <li key={m.index} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-raise px-3 py-2 text-[13px] font-extrabold">
                        <span className="min-w-0 flex-1">
                          <span className="text-text">{m.row.character}</span> · {m.row.scene}
                          {m.row.pack != null && <span className="text-amber"> · pack {m.row.pack}</span>}
                          {m.row.actor && <span className="text-muted"> · {m.row.actor}</span>}
                          {m.row.note && <span className="text-muted"> · “{m.row.note}”</span>}
                          <span className="text-ghost"> ({m.why})</span>
                        </span>
                        <select className="field h-9 max-w-[280px] text-[13px]" value={manual[m.index] ?? ""} onChange={(e) => setManual({ ...manual, [m.index]: e.target.value })} aria-label={`Match ${m.row.character}`}>
                          <option value="">Leave out</option>
                          {sc && (
                            <optgroup label={`In ${shortName(sc)}`}>
                              {sc.cast.map((ch) => (
                                <option key={ch} value={`${sc.id}|${ch}`}>
                                  {charName(data, ch)}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {m.elsewhere && (
                            <optgroup label="Same name, another scene">
                              {m.elsewhere.map((e) => (
                                <option key={e.sceneId} value={`${e.sceneId}|${e.charId}`}>
                                  {charName(data, e.charId)} in {shortName(sceneOf(data, e.sceneId))}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          <optgroup label="Anyone (actor name only)">
                            {allChars.map(([ch, c]) => (
                              <option key={ch} value={`|${ch}`}>
                                {c.name}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {quiet.length > 0 && (
              <p className="text-[13px] font-extrabold text-muted">
                Left out, no pack, actor or note ({quiet.length}): {quiet.map((m) => m.row.character).join(", ")}.
              </p>
            )}
            {plan.packDiffs.length > 0 && (
              <details className="text-[13px] font-extrabold">
                <summary className="cursor-pointer text-muted">{plan.packDiffs.length} rows where the sheet's pack differs from the chart (not changed)</summary>
                <ul className="mt-1.5 flex flex-col gap-0.5 text-soft">
                  {plan.packDiffs.map((p) => (
                    <li key={p.index}>
                      {shortName(sceneOf(data, p.sceneId))} · {charName(data, p.charId)}: sheet {p.sheet ?? "none"}, chart {p.chart == null ? "no mic" : `mic ${p.chart}`}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy || !Object.keys(patch).length}
                onClick={() => {
                  setBusy(true);
                  onImport(patch)
                    .then(onClose)
                    .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)))
                    .finally(() => setBusy(false));
                }}
                className="rounded-xl bg-lime px-4 py-2.5 font-black text-ink disabled:opacity-40"
              >
                {busy ? "Importing…" : "Import"}
              </button>
              <button type="button" onClick={() => setRows(null)} className="rounded-xl bg-chip px-4 py-2.5 font-black">
                Another file
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- admin

interface Computer {
  name: string;
  at: number;
  by?: string;
  show?: string;
}

function AdminView({ fb, user }: { fb: Fb; user: User }) {
  const people = useValue<Record<string, Person>>(fb.db, "micchart/access/people");
  const computers = useValue<Record<string, Computer>>(fb.db, "micchart/access/computers");
  const requests = useValue<Record<string, Computer>>(fb.db, "micchart/access/requests");
  const [email, setEmail] = useState("");
  const [asAdmin, setAsAdmin] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const by = user.email ?? "admin";
  const fail = (e: unknown) => setErr(e instanceof Error ? e.message : String(e));
  const add = () => {
    const e = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return setErr("That is not an e-mail address");
    setErr(null);
    set(ref(fb.db, `micchart/access/people/${emailKey(e)}`), { ...(asAdmin ? { admin: true } : {}), by, at: serverTimestamp() })
      .then(() => {
        setEmail("");
        setAsAdmin(false);
      })
      .catch(fail);
  };
  const ok = <T,>(v: Record<string, T> | null | undefined | Error) => (v && !(v instanceof Error) ? Object.entries(v) : []);
  const mine = emailKey(user.email ?? "");
  return (
    <main className="grid gap-5 px-6 pt-5 pb-10" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 420px), 1fr))" }}>
      <section className="flex flex-col gap-3 rounded-[24px] border border-line bg-card p-5">
        <h2 className="text-[18px] font-black">People</h2>
        <p className="text-[14px] font-extrabold text-muted">Google accounts that may see and edit the chart. Admins also manage this list and approve computers.</p>
        <div className="flex flex-wrap items-center gap-2">
          <input className="field min-w-[220px] flex-1 text-sm" type="email" placeholder="name@gmail.com" value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} aria-label="E-mail to approve" />
          <label className="flex items-center gap-2 text-[14px] font-extrabold">
            <input type="checkbox" className="size-5 accent-[#B8F25C]" checked={asAdmin} onChange={(e) => setAsAdmin(e.target.checked)} />
            Admin
          </label>
          <button type="button" onClick={add} className="rounded-xl bg-lime px-4 py-2.5 font-black text-ink">
            Add
          </button>
        </div>
        {err && <p className="text-[13px] font-extrabold text-coral-text">{err}</p>}
        <ul className="flex flex-col gap-1.5">
          {ok(people)
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([k, p]) => (
              <li key={k} className="flex items-center gap-3 rounded-xl bg-raise px-3 py-2">
                <span className="min-w-0 flex-1 truncate text-[15px] font-extrabold">{keyEmail(k)}</span>
                <label className="flex items-center gap-1.5 text-[13px] font-extrabold text-muted">
                  <input type="checkbox" className="size-4 accent-[#B8F25C]" checked={p.admin === true} disabled={k === mine} onChange={(e) => void update(ref(fb.db, `micchart/access/people/${k}`), { admin: e.target.checked }).catch(fail)} />
                  admin
                </label>
                <button
                  type="button"
                  disabled={k === mine}
                  title={k === mine ? "You cannot remove yourself" : undefined}
                  onClick={() => void ask(`Remove ${keyEmail(k)} from the mic chart?`, { ok: "Remove" }).then((y) => {
                    if (y) remove(ref(fb.db, `micchart/access/people/${k}`)).catch(fail);
                  })}
                  className="rounded-lg bg-chip p-1.5 text-soft disabled:opacity-30"
                  aria-label={`Remove ${keyEmail(k)}`}
                >
                  <Icon name="trash" size={16} />
                </button>
              </li>
            ))}
        </ul>
      </section>
      <section className="flex flex-col gap-3 rounded-[24px] border border-line bg-card p-5">
        <h2 className="text-[18px] font-black">Computers</h2>
        <p className="text-[14px] font-extrabold text-muted">StageMics computers that push and pull the chart. A computer asks the first time it pushes; approve it here once.</p>
        {ok(requests)
          .filter(([uid]) => !ok(computers).some(([k]) => k === uid))
          .map(([uid, c]) => (
          <div key={uid} className="flex flex-wrap items-center gap-3 rounded-xl border-2 border-amber/50 bg-amber-bg px-3 py-2.5">
            <span className="min-w-0 flex-1 text-[15px] font-extrabold text-amber-text">
              “{c.name}” wants in{c.show ? ` (show: ${c.show})` : ""} · {when(c.at)}
            </span>
            <button
              type="button"
              onClick={() =>
                void update(ref(fb.db, "micchart/access"), { [`computers/${uid}`]: { name: c.name.slice(0, 60), by, at: serverTimestamp() }, [`requests/${uid}`]: null }).catch(fail)
              }
              className="rounded-xl bg-lime px-3.5 py-2 font-black text-ink"
            >
              Approve
            </button>
            <button type="button" onClick={() => void remove(ref(fb.db, `micchart/access/requests/${uid}`)).catch(fail)} className="rounded-xl bg-chip px-3.5 py-2 font-black">
              Dismiss
            </button>
          </div>
        ))}
        <ul className="flex flex-col gap-1.5">
          {ok(computers).map(([uid, c]) => (
            <li key={uid} className="flex items-center gap-3 rounded-xl bg-raise px-3 py-2">
              <Icon name="desk" size={18} />
              <span className="min-w-0 flex-1 truncate text-[15px] font-extrabold">{c.name}</span>
              <span className="text-[12px] font-extrabold text-muted">approved {when(c.at)}</span>
              <button type="button" onClick={() => void ask(`Stop “${c.name}” from pushing and pulling the chart?`, { ok: "Remove" }).then((y) => {
                  if (y) remove(ref(fb.db, `micchart/access/computers/${uid}`)).catch(fail);
                })} className="rounded-lg bg-chip p-1.5 text-soft" aria-label={`Remove ${c.name}`}>
                <Icon name="trash" size={16} />
              </button>
            </li>
          ))}
          {!ok(computers).length && !ok(requests).length && <li className="text-[14px] font-extrabold text-ghost">No computers yet.</li>}
        </ul>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Root />);
