// Loading placeholders shaped like the real inbox: chat rows on the left, message bubbles in the conversation.
// Decorative only: the container carries role="status" and an accessible label; the shapes are aria-hidden.

const ROW_WIDTHS: Array<[number, number]> = [[58, 82], [44, 70], [66, 54], [38, 76], [52, 62], [47, 80], [61, 48], [40, 68]];

export function ChatListSkeleton() {
  return (
    <div className="wa-skel-list" role="status" aria-label="Loading chats" aria-busy="true">
      {ROW_WIDTHS.map(([name, preview], i) => (
        <div key={i} className="wa-skel-row" aria-hidden="true">
          <span className="wa-skel wa-skel-avatar" />
          <span className="wa-skel-lines">
            <span className="wa-skel-top"><span className="wa-skel wa-skel-line" style={{ width: name + "%" }} /><span className="wa-skel wa-skel-time" /></span>
            <span className="wa-skel wa-skel-line wa-skel-sub" style={{ width: preview + "%" }} />
          </span>
        </div>
      ))}
    </div>
  );
}

/** Incoming (left) and outgoing (right) bubbles of varied widths and heights, newest at the bottom like the real log. */
const BUBBLES: Array<{ out: boolean; w: number; lines: number }> = [
  { out: false, w: 46, lines: 1 }, { out: false, w: 62, lines: 2 }, { out: true, w: 38, lines: 1 },
  { out: true, w: 55, lines: 2 }, { out: false, w: 34, lines: 1 }, { out: true, w: 48, lines: 1 },
  { out: false, w: 58, lines: 3 }, { out: true, w: 30, lines: 1 },
];

export function ConversationSkeleton() {
  return (
    <div className="wa-skel-log wa-wall" role="status" aria-label="Loading messages" aria-busy="true">
      <span className="wa-skel wa-skel-day" aria-hidden="true" />
      {BUBBLES.map((b, i) => (
        <div key={i} className={"wa-skel-msg" + (b.out ? " wa-skel-out" : "")} aria-hidden="true">
          <span className="wa-skel wa-skel-bubble" style={{ width: b.w + "%", height: 14 + b.lines * 18 + "px" }} />
        </div>
      ))}
    </div>
  );
}

export const SKELETON_CSS = `
.wa-skel{display:block;background:var(--wa-active);border-radius:6px;position:relative;overflow:hidden}
.wa-skel::after{content:"";position:absolute;inset:0;transform:translateX(-100%);background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--wa-text) 7%,transparent),transparent);animation:wa-skel-shimmer 1.4s ease-in-out infinite}
@keyframes wa-skel-shimmer{100%{transform:translateX(100%)}}
@media (prefers-reduced-motion:reduce){.wa-skel::after{animation:none;display:none}}
.floq-reduced-motion .wa-skel::after{animation:none;display:none}
.wa-skel-list{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}
.wa-skel-row{display:flex;align-items:center;gap:12px;padding:10px 14px;height:72px;box-sizing:border-box}
.wa-skel-avatar{flex:none;width:49px;height:49px;border-radius:50%}
.wa-skel-lines{flex:1;min-width:0;display:flex;flex-direction:column;gap:9px}
.wa-skel-top{display:flex;align-items:center;justify-content:space-between;gap:12px}
.wa-skel-line{height:12px;border-radius:6px}
.wa-skel-sub{height:10px;opacity:.8}
.wa-skel-time{flex:none;width:34px;height:9px;border-radius:5px}
.wa-skel-log{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:flex-end;gap:8px;padding:16px 6%;overflow:hidden}
.wa-skel-day{align-self:center;width:72px;height:22px;border-radius:8px;margin-bottom:6px}
.wa-skel-msg{display:flex}
.wa-skel-out{justify-content:flex-end}
.wa-skel-bubble{border-radius:8px;max-width:420px;min-width:90px;background:color-mix(in srgb,var(--wa-text) 9%,var(--wa-panel))}
.wa-skel-day{background:color-mix(in srgb,var(--wa-text) 9%,var(--wa-panel))}
.wa-skel-out .wa-skel-bubble{background:color-mix(in srgb,var(--wa-accent) 18%,var(--wa-panel))}
`;
