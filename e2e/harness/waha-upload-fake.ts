// Upload side of the WhatsApp harness (browser). Layers the pending-upload contract over the shared fake of the plugin's routes without touching it:
//   POST /v1/plugins/<id>/upload (raw bytes) -> {uploadId,size,filename,mime,expiresAt};  DELETE /v1/plugins/<id>/upload/<uploadId>;
//   send routes take {uploadId} and no data.
// Two modes: ?uploadBase=http://host:port sends real XHRs there (the spec runs a throttled server, see waha-upload-server.ts), the default keeps
// the bytes in memory so every other spec keeps working. Either way window.__uploadCalls holds the bodies exactly as the UI posted them.
import { RuntimeClient } from "@/lib/runtime/client";

type Fake = { fetch(path: string, init?: { method?: string; body?: unknown }): Promise<unknown> };
type Opts = { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void };
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4z8CAFQ0nCQCCmQ/h/mNylAAAAABJRU5ErkJggg==";
const SEND_ROUTES = /^\/(send-media|status\/(image|video|voice))(\?|$)/;

const b64 = async (blob: Blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

export function uploadHarness(fake: Fake, base: string | null) {
  const w = window as unknown as { __uploadCalls: Array<{ path: string; body: Record<string, unknown> }>; __uploadDeletes: string[] };
  w.__uploadCalls = [];
  w.__uploadDeletes = [];
  const store = new Map<string, { data: string; mime: string }>();
  const real = base ? new RuntimeClient(base, "test-token") : null;
  let n = 0;
  return {
    pluginUpload: (id: string, file: File, o: Opts = {}) => {
      if (real) return real.pluginUpload(id, file, o);
      return (async () => {
        const uploadId = "up-" + ++n;
        o.onProgress?.(file.size / 2, file.size);
        store.set(uploadId, { data: await b64(file), mime: file.type });
        o.onProgress?.(file.size, file.size);
        return { uploadId, size: file.size, filename: file.name, mime: file.type };
      })();
    },
    pluginUploadDelete: async (id: string, uploadId: string) => {
      w.__uploadDeletes.push(uploadId);
      store.delete(uploadId);
      if (real) await real.pluginUploadDelete(id, uploadId);
    },
    pluginFetch: (path: string, init?: { method?: string; body?: unknown }) => {
      const body = init?.body as Record<string, unknown> | undefined;
      if (SEND_ROUTES.test(path) && body && typeof body.uploadId === "string") {
        w.__uploadCalls.push({ path: path.split("?")[0], body });
        const { uploadId, ...rest } = body;
        // the shared fake still wants bytes for the media it later serves back: give it the stored ones (or a pixel when a real server holds them)
        const kept = store.get(uploadId);
        store.delete(uploadId);
        return fake.fetch(path, { ...init, body: { ...rest, data: kept?.data ?? PNG_1PX } });
      }
      return fake.fetch(path, init);
    },
  };
}
