import { useCallback, useEffect, useState } from "react";
import { PluginState, toast, usePluginApi, usePluginEvent } from "@/plugins/kit";
import { defineUiPlugin } from "@/plugins/sdk";
import { StorageSenseView, size, type Report, type StorageSenseState } from "./view";

export { size };
export type { StorageSenseState };

/** Storage Sense panel (footer popover and its expanded dialog). Thresholds and notifications live in Settings > Plugins. */
export function StorageSensePanel({ pluginId, onState, expanded }: { pluginId: string; onState?: (state: StorageSenseState) => void; expanded?: boolean }) {
  const api = usePluginApi(pluginId);
  const [state, setState] = useState<StorageSenseState | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState<"preview" | "clean" | null>(null);

  const load = useCallback(async () => {
    try { setFailed(null); const next = await api<StorageSenseState>("/state"); setState(next); onState?.(next); }
    catch (error) { setFailed(error instanceof Error ? error.message : "Request failed"); }
  }, [api, onState]);
  useEffect(() => { void load(); }, [load]);
  usePluginEvent(pluginId, "report", () => { void load(); });
  // While something runs, follow it even if the event frame is missed.
  const active = state?.activity != null;
  useEffect(() => { if (!active) return; const t = setInterval(() => { void load(); }, 4000); return () => clearInterval(t); }, [active, load]);

  const scan = async () => {
    setBusy("preview");
    try { await api("/scan", { method: "POST" }); await load(); }
    catch (error) { toast.error(error instanceof Error ? error.message : "Could not scan"); }
    finally { setBusy(null); }
  };
  const clean = async (categories: string[]) => {
    setBusy("clean");
    try {
      const report = await api<Report>("/run", { method: "POST", body: { dryRun: false, categories } });
      toast.success(report.counts.removed ? `Removed ${report.counts.removed} item(s)${report.freedBytes ? `, freed ${size(report.freedBytes)}` : ""}` : "Nothing needed removing");
      await load();
    } catch (error) { toast.error(error instanceof Error ? error.message : "Could not clean"); await load(); }
    finally { setBusy(null); }
  };

  if (failed) return <PluginState state="error" description={failed} onRetry={() => void load()} />;
  if (!state) return <PluginState state="loading" />;
  return <StorageSenseView state={state} busy={busy} expanded={expanded} onScan={() => void scan()} onClean={(c) => void clean(c)} />;
}

// No views: Storage Sense lives in the footer (src/components/window/storage-sense-footer.tsx).
export default defineUiPlugin({});
