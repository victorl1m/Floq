/**
 * Coalesces terminal output into one write per animation frame.
 *
 * A TUI repaint (Claude Code, Codex) arrives as many small websocket frames. Writing each one separately makes
 * xterm parse and schedule a render per frame, so half-drawn screens can be painted between two frames. Joining
 * the chunks keeps one parse + one render per frame. A size cap and a timer keep a hidden tab (no rAF) bounded.
 * Synchronized output (DEC 2026) is honored by xterm itself; joining only makes the 2026h..2026l span arrive whole.
 */
export interface WriteTarget {
    write(data: string, callback?: () => void): void;
}

export interface WriteBatcher {
    push(data: string): void;
    /** Write everything queued now, in order. */
    flush(): void;
    /** Drop everything queued (the terminal is being reset). */
    clear(): void;
    dispose(): void;
}

export interface BatcherOptions {
    raf?: (cb: () => void) => number;
    caf?: (id: number) => void;
    /** Flush at once beyond this many characters. */
    maxChars?: number;
    /** Flush anyway after this long, for tabs where animation frames are paused. */
    maxDelayMs?: number;
}

export function createWriteBatcher(target: () => WriteTarget | null | undefined, options: BatcherOptions = {}): WriteBatcher {
    const raf = options.raf ?? ((cb) => requestAnimationFrame(cb));
    const caf = options.caf ?? ((id) => cancelAnimationFrame(id));
    const maxChars = options.maxChars ?? 512 * 1024;
    const maxDelayMs = options.maxDelayMs ?? 250;
    let chunks: string[] = [];
    let size = 0;
    let frame: number | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cancel = () => {
        if (frame !== null) { caf(frame); frame = null; }
        clearTimeout(timer);
        timer = undefined;
    };
    const flush = () => {
        cancel();
        if (!chunks.length) return;
        const data = chunks.length === 1 ? chunks[0] : chunks.join("");
        chunks = [];
        size = 0;
        target()?.write(data);
    };
    return {
        push(data) {
            if (!data) return;
            chunks.push(data);
            size += data.length;
            if (size >= maxChars) { flush(); return; }
            if (frame === null) frame = raf(() => { frame = null; flush(); });
            if (timer === undefined) timer = setTimeout(flush, maxDelayMs);
        },
        flush,
        clear() { cancel(); chunks = []; size = 0; },
        dispose: flush,
    };
}
