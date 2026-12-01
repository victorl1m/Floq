import { useCallback, useState } from "react";
import { IconAlertTriangle, IconArrowsMaximize, IconTrash } from "@tabler/icons-react";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { usePlugins } from "@/plugins/host";
import { isActive } from "@/plugins/registry";
import { StorageSensePanel, type StorageSenseState } from "@/plugins/storage-sense";

const ID = "storage-sense";

/** Footer button right of memory usage: free space at a glance (red below 15%), the storage manager in a popover, a fuller view in a dialog. Hidden when the plugin is off. */
export function StorageSenseFooterButton() {
  const plugin = usePlugins().all.find((p) => p.id === ID);
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [state, setState] = useState<StorageSenseState | null>(null);
  const onState = useCallback((next: StorageSenseState) => setState(next), []);
  if (!plugin || !isActive(plugin)) return null;
  const low = state?.lowSpace === true;
  const attention = state?.report?.counts.attention ?? 0;
  const review = () => { setOpen(true); requestAnimationFrame(() => document.getElementById("ss-reclaim")?.scrollIntoView({ block: "start" })); };
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="xs" type="button" data-testid="storage-sense-footer" title={low ? "Disk space is low: review what can be freed" : "Storage Sense"} aria-label={low ? `Low disk space, ${state?.freePercent}% free. Review storage` : "Show Storage Sense"}
            className={cn("gap-1.5 px-2 text-[11px] text-muted-foreground tabular-nums", open && "bg-muted text-foreground", low && "text-destructive hover:text-destructive")}>
            {low ? <IconAlertTriangle size={12} stroke={1.5} /> : <IconTrash size={12} stroke={1.5} />}
            <span>{low ? `Low space · ${state?.freePercent}% free` : state?.freePercent != null ? `${state.freePercent}% free` : "Storage"}</span>
            {low && <span className="font-medium underline-offset-2 hover:underline" role="presentation" onClick={(e) => { e.preventDefault(); e.stopPropagation(); review(); }}>Review</span>}
            {!low && attention > 0 && <span className="size-1.5 rounded-full bg-destructive" aria-label={`${attention} item(s) need attention`} />}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" side="top" className="w-[440px] p-0" data-testid="storage-sense-popover">
          <div className="flex justify-end px-2 pt-2"><Button variant="ghost" size="xs" onClick={() => { setOpen(false); setFull(true); }}><IconArrowsMaximize size={12} /> Full view</Button></div>
          <ScrollArea className="max-h-[68vh]"><div className="px-3 pb-3"><StorageSensePanel pluginId={ID} onState={onState} /></div></ScrollArea>
        </PopoverContent>
        {/* Loads the state once while closed, so the button can show free space. */}
        {!open && !state && <span hidden><StorageSensePanel pluginId={ID} onState={onState} /></span>}
      </Popover>
      <Dialog open={full} onOpenChange={setFull}>
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-hidden p-0">
          <DialogHeader className="px-4 pt-4"><DialogTitle>Storage</DialogTitle></DialogHeader>
          <ScrollArea className="max-h-[calc(85vh-3.5rem)]"><div className="px-4 pb-4"><StorageSensePanel pluginId={ID} onState={onState} expanded /></div></ScrollArea>
        </DialogContent>
      </Dialog>
    </>
  );
}
