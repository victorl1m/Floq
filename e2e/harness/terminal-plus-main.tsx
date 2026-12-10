// Terminal view harness: the real TerminalPanel under RuntimeProvider with a titlebar slot; the runtime is mocked by Playwright.
import React, { useEffect, useRef } from "react";
import ReactDOM from "react-dom/client";
import "@/index.css";
import "./font-shim";
import { RuntimeProvider, useRuntime } from "@/lib/runtime/store";
import { setTitlebarSlot } from "@/lib/titlebar-slot";
import { TooltipProvider } from "@/components/ui/tooltip";
import TerminalPanel from "@/components/agents/terminal-panel";
import { Terminal } from "@xterm/xterm";

// Instrumentation for the flicker spec: count xterm instances and writes.
const probe = ((window as unknown as { __term: { created: number; writes: number; resizes: number } }).__term = { created: 0, writes: 0, resizes: 0 });
const origWrite = Terminal.prototype.write;
Terminal.prototype.write = function (this: Terminal, data: string | Uint8Array, cb?: () => void) { if (data.length) probe.writes++; return origWrite.call(this, data, cb); };
const origOpen = Terminal.prototype.open;
Terminal.prototype.open = function (this: Terminal, el: HTMLElement) { probe.created++; return origOpen.call(this, el); };
const origResize = Terminal.prototype.resize;
Terminal.prototype.resize = function (this: Terminal, c: number, r: number) { probe.resizes++; return origResize.call(this, c, r); };

function Go() {
  const { navigate, loaded } = useRuntime();
  const done = useRef(false);
  useEffect(() => { if (loaded && !done.current) { done.current = true; navigate("terminal"); } }, [loaded, navigate]);
  return null;
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <RuntimeProvider><TooltipProvider>
    <div className="dark flex h-screen flex-col bg-background text-foreground">
      <div ref={setTitlebarSlot} data-testid="titlebar" className="flex h-9 items-center gap-1 border-b px-2" />
      <div className="relative min-h-0 flex-1"><TerminalPanel /></div>
    </div>
    <Go />
  </TooltipProvider></RuntimeProvider>,
);
