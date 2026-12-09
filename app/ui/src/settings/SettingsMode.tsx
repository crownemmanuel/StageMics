// Settings screen (the gear next to Build): General, Desk & mics, Backstage. #settings/<page> opens a page.

import { useEffect, useState } from "react";
import { ImportDialog } from "../build/Library.tsx";
import { Icon, cx, type IconName } from "../lib/ui.tsx";
import { BackstagePage, DeskPage, GeneralPage } from "./SettingsPages.tsx";

export type SettingsPageKind = "general" | "desk" | "backstage";
const PAGES: { kind: SettingsPageKind; icon: IconName; label: string }[] = [
  { kind: "general", icon: "gear", label: "General" },
  { kind: "desk", icon: "desk", label: "Desk & mics" },
  { kind: "backstage", icon: "phone", label: "Backstage" },
];
const readPage = (): SettingsPageKind => {
  const want = location.hash.split("/")[1];
  return PAGES.some((p) => p.kind === want) ? (want as SettingsPageKind) : "general";
};

export function SettingsMode() {
  const [page, setPage] = useState<SettingsPageKind>(readPage);
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    const f = () => location.hash.startsWith("#settings") && setPage(readPage());
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  const open = (p: SettingsPageKind) => {
    location.hash = p === "general" ? "#settings" : `#settings/${p}`;
    setPage(p);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-wrap">
      <aside aria-label="Settings pages" className="scroll-thin flex max-h-[calc(100vh-86px)] max-h-[calc(100dvh-86px)] max-w-[300px] touch-pan-y overscroll-contain flex-[1_1_260px] flex-col gap-1.5 overflow-y-auto border-r border-line px-3.5 py-5">
        <div className="px-2.5 pb-2 text-[13px] font-extrabold tracking-[1.5px] text-muted">SETTINGS</div>
        {PAGES.map((p) => (
          <button key={p.kind} type="button" onClick={() => open(p.kind)} aria-current={page === p.kind ? "page" : undefined} className={cx("flex items-center gap-3 rounded-[14px] p-3 text-left text-[15px] font-extrabold", page === p.kind ? "bg-sel text-text" : "text-soft")}>
            <Icon name={p.icon} stroke={2.2} />
            {p.label}
          </button>
        ))}
      </aside>
      <main className="flex min-w-0 flex-[999_1_560px] flex-col gap-7 px-7 pt-6 pb-8">
        {page === "general" && <GeneralPage onImport={() => setImporting(true)} />}
        {page === "desk" && <DeskPage />}
        {page === "backstage" && <BackstagePage />}
      </main>
      {importing && <ImportDialog onClose={() => setImporting(false)} />}
    </div>
  );
}
