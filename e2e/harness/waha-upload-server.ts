// A stand-in for the runtime's upload routes, for the upload specs (node). Reads the body slowly so the browser reports real upload progress,
// and records what happened: finished uploads, transfers cut by the client, DELETEs.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface UploadServer {
  url: string;
  stored: Array<{ uploadId: string; size: number; filename: string; mime: string }>;
  aborted: number;
  deletes: string[];
  /** The next upload is refused with this error (413 file_too_large, a user-ready message). */
  failNext: boolean;
  close(): Promise<void>;
}

export async function startUploadServer(bytesPerSecond: number): Promise<UploadServer> {
  const s: UploadServer = { url: '', stored: [], aborted: 0, deletes: [], failNext: false, close: async () => undefined };
  let n = 0;
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type,x-floq-filename,x-floq-organization', 'Access-Control-Allow-Methods': 'POST,DELETE,OPTIONS' };
  const json = (res: import('node:http').ServerResponse, status: number, body: unknown) => { res.writeHead(status, { ...cors, 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const drain = (req: IncomingMessage) => new Promise<number>((resolve, reject) => {
    let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; req.pause(); setTimeout(() => req.resume(), (c.length / bytesPerSecond) * 1000); });
    req.on('end', () => resolve(size));
    req.on('error', reject);
    req.on('close', () => { if (!req.complete) reject(new Error('aborted')); });
  });
  const server: Server = createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const url = req.url ?? '';
    if (req.method === 'POST' && /^\/v1\/plugins\/[^/]+\/upload$/.test(url)) {
      if (s.failNext) {
        s.failNext = false;
        req.resume();
        req.on('end', () => json(res, 413, { error: { code: 'file_too_large', message: 'That file is too big for this server (limit 100 MB).' } }));
        return;
      }
      drain(req).then((size) => {
        const uploadId = 'srv-' + ++n, filename = decodeURIComponent(String(req.headers['x-floq-filename'] ?? '')), mime = String(req.headers['content-type'] ?? '');
        s.stored.push({ uploadId, size, filename, mime });
        json(res, 200, { uploadId, size, filename, mime, expiresAt: Date.now() + 3_600_000 });
      }, () => { s.aborted++; });
      return;
    }
    const del = /^\/v1\/plugins\/[^/]+\/upload\/([^/]+)$/.exec(url);
    if (req.method === 'DELETE' && del) { s.deletes.push(del[1]); json(res, 200, {}); return; }
    json(res, 404, { error: { code: 'not_found', message: 'no such route' } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  s.url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  s.close = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
  return s;
}
