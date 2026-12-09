// The green room TV (served by StageMics at /greenroom on the show network): the scene on stage and the next
// one, live, in the look the operator or the stage manager picked (layout, background colour, what to show).
// It only listens to the backstage feed; nothing can be changed from here. docs/APP.md, "Green room display".

import "./app.css";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { GreenroomDisplay, useHideCursor } from "./greenroom/Display.tsx";
import { useStageLive } from "./lib/stageFeed.ts";

function Page() {
  const live = useStageLive();
  useHideCursor();
  const [hint, setHint] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setHint(false), 6000);
    // Keep the TV's screen on where the browser allows it (it may refuse on plain http: harmless).
    const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<unknown> } };
    const keep = () => void nav.wakeLock?.request("screen").catch(() => {});
    keep();
    document.addEventListener("visibilitychange", keep);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", keep);
    };
  }, []);
  const full = () => (document.fullscreenElement ? void document.exitFullscreen() : void document.documentElement.requestFullscreen?.().catch(() => {}));
  return (
    <div className="fixed inset-0" onDoubleClick={full}>
      {live ? (
        <GreenroomDisplay view={live.view} className="h-full w-full" />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-ink text-[3vmin] font-extrabold text-muted">Connecting to StageMics…</div>
      )}
      {hint && <div className="pointer-events-none fixed top-4 right-4 rounded-full bg-black px-4 py-2 text-sm font-extrabold text-white">Double-click for full screen</div>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Page />);
