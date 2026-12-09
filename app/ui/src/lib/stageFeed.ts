// The show-network feed for pages that StageMics serves to other devices: the mic chart's view-only page,
// the green room TV and its controls. It is the backstage phones' WebSocket (/ws?role=backstage): one
// connection per page, shared by every component that asks, carrying the backstage view (scenes, casts and
// mics, who is live, the green room look). Commands it can send are only those the server allows from the
// backstage page (spec.ts: backstage: true); the server checks that, not this file.

import { useEffect, useState } from "react";
import type { BackstageView } from "../../../server/model.ts";

export interface StageLive {
  active: string | null;
  next: string | null;
  view: BackstageView;
}

export const hostedByFirebase = () => /\.(web\.app|firebaseapp\.com)$/.test(location.hostname);

/** Is this page served by StageMics (the show network) rather than Firebase Hosting? */
export async function servedByStage(): Promise<boolean> {
  if (hostedByFirebase() || location.protocol === "file:") return false;
  try {
    const r = await fetch("/api/ping");
    return r.ok && ((await r.json()) as { app?: string }).app === "stagemics";
  } catch {
    return false;
  }
}

let latest: StageLive | null = null;
const listeners = new Set<(v: StageLive | null) => void>();
let sock: WebSocket | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let wait = 1000;
let id = 1;
const waiting = new Map<number, (r: { ok: boolean; error?: string; result?: unknown }) => void>();

function publish(v: StageLive | null) {
  latest = v;
  for (const f of listeners) f(v);
}

function open() {
  clearTimeout(timer);
  const s = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?role=backstage`);
  sock = s;
  s.onmessage = (e) => {
    let m: { t?: string; view?: BackstageView; id?: number; ok?: boolean; error?: string; result?: unknown };
    try {
      m = JSON.parse(String(e.data));
    } catch {
      return;
    }
    if (m.t === "backstage" && m.view) {
      wait = 1000;
      publish({ active: m.view.activeSceneId, next: m.view.nextSceneId, view: m.view });
    } else if (m.t === "res" && typeof m.id === "number") {
      waiting.get(m.id)?.({ ok: !!m.ok, error: m.error, result: m.result });
      waiting.delete(m.id);
    }
  };
  s.onclose = () => {
    if (sock !== s) return;
    sock = null;
    publish(null);
    for (const [k, f] of waiting) {
      waiting.delete(k);
      f({ ok: false, error: "Lost StageMics: try again in a moment" });
    }
    if (!listeners.size) return;
    timer = setTimeout(open, wait);
    wait = Math.min(wait * 2, 15000);
  };
}

/** The live feed, or null while connecting (and always on Firebase Hosting, where there is no StageMics). */
export function useStageLive(on = true): StageLive | null {
  const [v, setV] = useState<StageLive | null>(latest);
  useEffect(() => {
    if (!on || hostedByFirebase() || location.protocol === "file:") return;
    listeners.add(setV);
    setV(latest);
    if (!sock) open();
    return () => {
      listeners.delete(setV);
      if (!listeners.size) {
        clearTimeout(timer);
        const s = sock;
        sock = null;
        latest = null;
        s?.close();
      }
    };
  }, [on]);
  return v;
}

/** Send a command over the feed (only those allowed from the backstage page). */
export function stageCmd<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!sock || sock.readyState !== WebSocket.OPEN) return reject(new Error("Not connected to StageMics"));
    const n = id++;
    waiting.set(n, (r) => (r.ok ? resolve(r.result as T) : reject(new Error(r.error || "StageMics refused"))));
    sock.send(JSON.stringify({ t: "cmd", id: n, cmd, args }));
  });
}
