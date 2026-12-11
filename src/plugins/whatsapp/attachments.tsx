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

/** File extension for the type badge: "apk", "pdf"; at most 4 characters, or "" when the name has none. */
export const extOf = (name: string) => (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] ?? "").slice(0, 4).toUpperCase();
const catOf = (ext: string): string => /^(PDF)$/.test(ext) ? "pdf" : /^(ZIP|RAR|7Z|TAR|GZ)$/.test(ext) ? "zip" : /^(APK|EXE|MSI|DMG|DEB)$/.test(ext) ? "app" : /^(DOC|DOCX|ODT|TXT|RTF)$/.test(ext) ? "doc" : /^(XLS|XLSX|CSV|ODS)$/.test(ext) ? "sheet" : /^(PPT|PPTX|KEY)$/.test(ext) ? "slide" : "file";
const typeLine = (a: Attachment) => [KIND_LABEL[a.kind], formatBytes(a.file.size), a.kind === "document" ? extOf(a.file.name) : ""].filter(Boolean).join(" · ");
const mb = (n: number) => (n / 1024 / 1024).toFixed(1);

/** A name that keeps its start and its last characters (the extension) when it does not fit: the middle is elided by CSS, the text stays whole for readers. */
function MidName({ name }: { name: string }) {
  const cut = name.length > 14 ? name.length - 10 : name.length;
  return <b className="wa-mid" title={name}><span className="wa-mid-h">{name.slice(0, cut)}</span><span className="wa-mid-t">{name.slice(cut)}</span></b>;
}

/** The file-type badge: a page with the extension on it (the document, audio or app icon is only the fallback for files without one). */
function FileType({ a, mini }: { a: Attachment; mini?: boolean }) {
  const ext = a.kind === "audio" ? "" : extOf(a.file.name);
  return (
    <span className={"wa-ftype" + (mini ? " wa-ftype-mini" : "")} data-cat={a.kind === "audio" ? "audio" : catOf(ext)} aria-hidden="true">
      {a.kind === "audio" ? <IconAudio /> : <IconDocument />}
      {ext && <i>{ext}</i>}
    </span>
  );
}

/** The selected file, large: the photo or video itself, or a centered document card; below it one status line with progress and Cancel, or the error with Retry and Remove. */
function Preview({ a, onRemove, onRetry }: { a: Attachment; onRemove: (id: string) => void; onRetry: (id: string) => void }) {
  const up = a.up;
  return (
    <div className="wa-prev" data-kind={a.kind} data-state={up.status} aria-label={`Preview of ${a.file.name}`}>
      {a.kind === "image" && <div className="wa-prev-media"><img src={a.previewUrl} alt={a.file.name} draggable={false} /></div>}
      {a.kind === "video" && <div className="wa-prev-media"><video src={a.previewUrl} controls muted preload="metadata" aria-label={a.file.name} /></div>}
      {!a.previewUrl && (
        <div className="wa-prev-doc">
          <FileType a={a} />
          <MidName name={a.file.name} />
          <span className="wa-prev-meta">{typeLine(a)}</span>
        </div>
      )}
      {up.status === "uploading" && (
        <div className="wa-prev-state" role="status">
          <span className="wa-prev-row"><span>Uploading… {mb((a.file.size * up.pct) / 100)} of {mb(a.file.size)} MB</span><b>{up.pct}%</b></span>
          <span className="wa-prev-row">
            <span className="wa-pbar" role="progressbar" aria-label={`Uploading ${a.file.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={up.pct}><i style={{ width: up.pct + "%" }} /></span>
            <button type="button" className="wa-prev-btn" aria-label={`Cancel upload of ${a.file.name}`} onClick={() => onRemove(a.id)}>Cancel</button>
          </span>
        </div>
      )}
      {up.status === "error" && (
        <div className="wa-prev-state wa-prev-error" role="alert">
          <span className="wa-prev-row"><IconAlert /><span className="wa-prev-msg">{up.message}</span></span>
          <span className="wa-prev-row wa-prev-btns">
            <button type="button" className="wa-prev-btn" onClick={() => onRetry(a.id)}><IconRefresh />Retry</button>
            <button type="button" className="wa-prev-btn" aria-label={`Remove ${a.file.name} from the message`} onClick={() => onRemove(a.id)}>Remove</button>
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
      <ul className="wa-strip" aria-label="Attached files">
        {items.map((a) => (
          <li key={a.id} className={"wa-att wa-att-" + (a.previewUrl ? "thumb" : "chip")} data-state={a.up.status} data-active={a.id === active.id || undefined}>
            <button
              type="button" className="wa-att-sel" title={a.file.name} aria-label={`Show ${a.file.name}`} aria-current={a.id === active.id || undefined}
              onClick={() => onSelect(a.id)}
              onKeyDown={(e) => {
                if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); const sels = Array.from(e.currentTarget.closest("ul")!.querySelectorAll<HTMLElement>(".wa-att-sel")); const at = sels.indexOf(e.currentTarget); onRemove(a.id); (sels[at + 1] ?? sels[at - 1])?.focus(); }
                else if (e.key === "ArrowRight" || e.key === "ArrowLeft") { const sels = Array.from(e.currentTarget.closest("ul")!.querySelectorAll<HTMLElement>(".wa-att-sel")); sels[sels.indexOf(e.currentTarget) + (e.key === "ArrowRight" ? 1 : -1)]?.focus(); e.preventDefault(); }
              }}
            >
              {a.kind === "image" && <img src={a.previewUrl} alt="" draggable={false} />}
              {a.kind === "video" && <><video src={a.previewUrl} muted preload="metadata" aria-hidden="true" /><span className="wa-att-play"><IconPlay /></span></>}
              {!a.previewUrl && <FileType a={a} mini />}
              {a.up.status === "error" && <span className="wa-att-err" title={a.up.message}><IconAlert /></span>}
            </button>
            {a.up.status === "uploading" && <span className="wa-att-bar" role="progressbar" aria-label={`Uploading ${a.file.name} in the strip`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={a.up.pct}><i style={{ width: a.up.pct + "%" }} /></span>}
            <button type="button" className="wa-att-x" aria-label={`Remove ${a.file.name}`} onClick={() => onRemove(a.id)}><IconX /></button>
          </li>
        ))}
        {onAdd && <li className="wa-att-addwrap"><button type="button" className="wa-att-add" aria-label="Add more files" onClick={onAdd}><IconPlus /></button></li>}
      </ul>
    </div>
  );
}
