// Start a recording on Shader from StageMics (docs/SHADER-STAGENET.md §6), only when Shader allowed it.
//  · Offered after a scene goes live while Shader is connected but not recording (runtime.shader.offerStart).
//    The scene is already live: this dialog only follows it, and nothing about the scene waits on Shader.
//  · Or opened at any time: the Start recording button on the Shader card and in the Video pill's menu.
// It lists Shader's cameras (its defaults ticked) and a take name; Start asks Shader, which runs its own
// pre-flight and says why it cannot. There is no stop from here.

import { useEffect, useRef, useState } from "react";
import { cmd, toast, useOp } from "../lib/store.ts";
import { cx } from "../lib/ui.tsx";

interface Input {
  id: string;
  name: string;
  signal: boolean;
  format: string | null;
  default: boolean;
}

const OPEN = "mics:shader-start";
/** Open the dialog (Start recording buttons). */
export const openShaderStart = () => window.dispatchEvent(new Event(OPEN));

export function ShaderStartDialog() {
  const offer = useOp((s) => s.runtime?.shader.offerStart ?? null);
  const showName = useOp((s) => s.show?.name ?? "Show");
  const [open, setOpen] = useState<"offer" | "button" | null>(null);
  const [inputs, setInputs] = useState<Input[] | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const offered = useRef<number>(0);

  const start = (why: "offer" | "button") => {
    setOpen(why);
    setInputs(null);
    setError(null);
    setName(`${showName} · ${new Date().toLocaleDateString(undefined, { day: "numeric", month: "short" })}`);
    void cmd<{ recording: boolean; inputs: Input[] }>("shader.inputs", {}, { quiet: true }).then(
      (r) => {
        setInputs(r.inputs);
        setChosen(new Set(r.inputs.filter((i) => i.default).map((i) => i.id)));
        if (r.recording) setError("Shader is already recording.");
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  };
  useEffect(() => {
    const f = () => start("button");
    window.addEventListener(OPEN, f);
    return () => window.removeEventListener(OPEN, f);
  });
  // Each new offer opens the dialog once.
  useEffect(() => {
    if (offer && offer.at !== offered.current && !open) {
      offered.current = offer.at;
      start("offer");
    }
    if (!offer && open === "offer") setOpen(null);
  }, [offer]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!open) return null;
  const close = (dismiss?: "now" | "tonight") => {
    if (open === "offer" || dismiss === "tonight") void cmd("shader.dismiss", { tonight: dismiss === "tonight" }, { quiet: true }).catch(() => {});
    setOpen(null);
  };
  const defaults = inputs?.filter((i) => i.default).map((i) => i.id) ?? [];
  const isDefault = defaults.length === chosen.size && defaults.every((id) => chosen.has(id));
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await cmd<{ started: boolean; take: string }>("shader.start", { inputs: isDefault ? "default" : [...chosen], name }, { quiet: true });
      toast(r.started ? `Shader is recording “${r.take}”` : `Shader was already recording “${r.take}”`);
      setOpen(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-[56] flex items-center justify-center bg-[rgba(5,7,10,0.72)] p-6">
      <div role="dialog" aria-label="Start Shader recording" className="flex w-full max-w-[520px] flex-col gap-4 rounded-[28px] border border-line2 bg-card p-7">
        <p className="text-[19px] leading-snug font-black">{open === "offer" && offer ? `Scene ${offer.code} is live and Shader isn't recording. Start recording now?` : "Start recording on Shader?"}</p>
        <div className="flex flex-col gap-1.5 rounded-2xl bg-well p-3">
          <span className="text-[13px] font-black text-muted">Cameras (Shader's defaults are ticked)</span>
          {!inputs && !error && <span className="text-[14px] font-bold text-muted">Asking Shader…</span>}
          {inputs?.map((i) => (
            <label key={i.id} className="flex items-center gap-3 text-[15px] font-extrabold">
              <input
                type="checkbox"
                className="size-5 accent-[#B8F25C]"
                checked={chosen.has(i.id)}
                onChange={(e) => setChosen((c) => {
                  const n = new Set(c);
                  if (e.target.checked) n.add(i.id);
                  else n.delete(i.id);
                  return n;
                })}
              />
              {i.name}
              <span className={cx("text-[12px] font-bold", i.signal ? "text-dim" : "text-coral-text")}>{i.signal ? (i.format ?? "") : "no signal"}</span>
            </label>
          ))}
        </div>
        <label className="flex flex-col gap-1.5 text-[13px] font-extrabold text-muted">
          Take name
          <input className="field text-[15px]" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
        </label>
        {error && <span role="alert" className="text-[14px] font-black text-coral-text">{error}</span>}
        <span className="text-[13px] font-bold text-muted">Shader shows that StageMics started it. Stopping stays on Shader.</span>
        <div className="flex flex-wrap justify-end gap-2">
          {open === "offer" && (
            <button type="button" disabled={busy} onClick={() => close("tonight")} className="rounded-2xl bg-chip px-4 py-3 text-[15px] font-black">
              Don't ask again tonight
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => close("now")} className="rounded-2xl bg-chip px-4 py-3 text-[15px] font-black">
            Not now
          </button>
          <button type="button" disabled={busy || !inputs || !chosen.size} onClick={() => void go()} className="rounded-2xl bg-coral px-5 py-3 text-[15px] font-black text-ink disabled:opacity-50">
            {busy ? "Starting…" : "Start recording"}
          </button>
        </div>
      </div>
    </div>
  );
}
