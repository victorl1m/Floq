import { formatBytes, kindOfFile, type AttachmentKind } from "./composer-utils";
import { IconAudio, IconDocument, IconPlay, IconPlus } from "./icons-composer";
import { IconAlert, IconRefresh, IconX } from "./icons";

/** Where an attachment's bytes are: still on their way (pct 0-100), stored by the runtime under an id the send route takes, or failed. */
export type UploadState = { status: "uploading"; pct: number } | { status: "done"; uploadId: string } | { status: "error"; message: string };
export interface Attachment { id: string; file: File; kind: AttachmentKind; previewUrl?: string /* object URL for image/video, revoked by the composer */; up: UploadState }

let seq = 0;
export function makeAttachment(file: File): Attachment {
  const kind = kindOfFile(file);
  return { id: `att-${Date.now().toString(36)}-${++seq}`, file, kind, up: { status: "uploading", pct: 0 }, previewUrl: kind === "image" || kind === "video" ? URL.createObjectURL(file) : undefined };
}
export const revokeAttachment = (a: Attachment) => { if (a.previewUrl) URL.revokeObjectURL(a.previewUrl); };

const KIND_LABEL: Record<AttachmentKind, string> = { image: "Photo", video: "Video", audio: "Audio", document: "Document" };
const typeLine = (a: Attachment) => `${KIND_LABEL[a.kind]} · ${formatBytes(a.file.size)}`;

/** A ring with the percent inside: the upload's progress for one file. */
function Ring({ pct, label }: { pct: number; label: string }) {
  const r = 17, c = 2 * Math.PI * r;
  return (
    <span className="wa-ring" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r={r} className="wa-ring-bg" /><circle cx="20" cy="20" r={r} className="wa-ring-fg" strokeDasharray={c} strokeDashoffset={c * (1 - pct / 100)} /></svg>
      <b aria-hidden="true">{pct}%</b>
    </span>
  );
}

/** The selected file, large: the photo or video itself, or a file card; with its upload progress, cancel, or error with Retry and Remove on top. */
function Preview({ a, onRemove, onRetry }: { a: Attachment; onRemove: (id: string) => void; onRetry: (id: string) => void }) {
  return (
    <div className="wa-prev" data-kind={a.kind} data-state={a.up.status} aria-label={`Preview of ${a.file.name}`}>
      {a.kind === "image" && <img src={a.previewUrl} alt={a.file.name} draggable={false} />}
      {a.kind === "video" && <video src={a.previewUrl} controls muted preload="metadata" aria-label={a.file.name} />}
      {!a.previewUrl && (
        <div className="wa-prev-doc">
          <span className="wa-prev-ico">{a.kind === "audio" ? <IconAudio /> : <IconDocument />}</span>
          <b title={a.file.name}>{a.file.name}</b>
          <span>{typeLine(a)}</span>
        </div>
      )}
      {a.up.status === "uploading" && (
        <div className="wa-prev-state" role="status">
          <Ring pct={a.up.pct} label={`Uploading ${a.file.name}`} />
          <span>Uploading…</span>
          <button type="button" className="wa-prev-btn" aria-label={`Cancel upload of ${a.file.name}`} onClick={() => onRemove(a.id)}><IconX />Cancel</button>
        </div>
      )}
      {a.up.status === "error" && (
        <div className="wa-prev-state wa-prev-error" role="alert">
          <IconAlert />
          <span>{a.up.message}</span>
          <span className="wa-prev-btns">
            <button type="button" className="wa-prev-btn" onClick={() => onRetry(a.id)}><IconRefresh />Retry</button>
            <button type="button" className="wa-prev-btn" aria-label={`Remove ${a.file.name} from the message`} onClick={() => onRemove(a.id)}><IconX />Remove</button>
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * Preview area above the message field, as wide as the field: the selected file large, then a strip of thumbnails (select, remove, add more).
 * Each file shows its own upload progress; nothing can be sent until every upload is done.
 */
export function AttachmentTray({ items, activeId, onSelect, onRemove, onRetry, onAdd }: { items: Attachment[]; activeId?: string; onSelect: (id: string) => void; onRemove: (id: string) => void; onRetry: (id: string) => void; onAdd?: () => void }) {
  if (!items.length) return null;
  const active = items.find((a) => a.id === activeId) ?? items[items.length - 1];
  return (
    <div className="wa-tray" role="group" aria-label={`${items.length} attached file${items.length === 1 ? "" : "s"}`}>
      <Preview a={active} onRemove={onRemove} onRetry={onRetry} />
      <ul className="wa-strip">
        {items.map((a) => (
          <li key={a.id} className={"wa-att wa-att-" + (a.previewUrl ? "thumb" : "chip")} data-state={a.up.status} data-active={a.id === active.id || undefined}>
            <button type="button" className="wa-att-sel" aria-label={`Show ${a.file.name}`} aria-current={a.id === active.id || undefined} onClick={() => onSelect(a.id)}>
              {a.kind === "image" && <img src={a.previewUrl} alt="" draggable={false} />}
              {a.kind === "video" && <><video src={a.previewUrl} muted preload="metadata" aria-hidden="true" /><span className="wa-att-play"><IconPlay /></span></>}
              {!a.previewUrl && (
                <>
                  <span className="wa-att-ico">{a.kind === "audio" ? <IconAudio /> : <IconDocument />}</span>
                  <span className="wa-att-meta"><b title={a.file.name}>{a.file.name}</b><span>{typeLine(a)}</span></span>
                </>
              )}
              {a.up.status === "error" && <span className="wa-att-err" title={a.up.message}><IconAlert /></span>}
            </button>
            {a.up.status === "uploading" && <span className="wa-att-bar" role="progressbar" aria-label={`Uploading ${a.file.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={a.up.pct}><i style={{ width: a.up.pct + "%" }} /></span>}
            <button type="button" className="wa-att-x" aria-label={`Remove ${a.file.name}`} onClick={() => onRemove(a.id)}><IconX /></button>
          </li>
        ))}
        {onAdd && <li className="wa-att-addwrap"><button type="button" className="wa-att-add" aria-label="Add more files" onClick={onAdd}><IconPlus /></button></li>}
      </ul>
    </div>
  );
}
