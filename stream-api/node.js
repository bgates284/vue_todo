// Runs STREAM's server (handler.js) under Node, in two ways:
//   - streamApi(): middleware for Vite's dev and preview servers (see vite.config.js), so `npm run dev` has a working proxy.
//   - `node stream-api/node.js`: a small server for the built site (dist) plus the API, for any host that runs Node.
//     PORT sets the port (default 5180); STREAM_ALLOW_PRIVATE=1 lets the proxy reach the local network.
import { createServer } from "node:http";
import { lookup } from "node:dns/promises";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, resolve as resolvePath, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { handle } from "./handler.js";

const resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** Connect-style middleware: answers /stream/api/*, and sends /stream/ folders to their index.html. */
export function streamApi({ allowPrivate = false } = {}) {
  return async (req, res, next) => {
    const path = (req.url ?? "").split("?")[0];
    if (/^\/stream(\/([\w-]+\/)*)?$/.test(path) && !path.startsWith("/stream/api/")) {
      if (!path.endsWith("/")) { res.writeHead(301, { location: path + "/" }); res.end(); return; }
      req.url = path + "index.html"; // Vite would otherwise answer a folder with the Vue app's page
      return next();
    }
    if (!path.startsWith("/stream/api/")) return next();
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
      const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url}`, { method: req.method, headers, signal: abort.signal });
      const response = await handle(request, { allowPrivate, resolve });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) { res.end(); return; }
      Readable.fromWeb(response.body).on("error", () => res.destroy()).pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(abort.signal.aborted ? 499 : 500);
      res.end();
    }
  };
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2" };

if (process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolvePath(fileURLToPath(import.meta.url), "../../dist");
  const api = streamApi({ allowPrivate: process.env.STREAM_ALLOW_PRIVATE === "1" });
  const port = Number(process.env.PORT) || 5180;
  createServer((req, res) => api(req, res, async () => {
    let path;
    try { path = normalize(join(root, decodeURIComponent((req.url ?? "/").split("?")[0]))); } catch { path = ""; }
    if (path !== root && !path.startsWith(root + sep)) { res.writeHead(400); res.end(); return; }
    let info = await stat(path).catch(() => null);
    if (info?.isDirectory()) { path = join(path, "index.html"); info = await stat(path).catch(() => null); }
    if (!info?.isFile()) { res.writeHead(404, { "content-type": "text/plain" }); res.end("Not found"); return; }
    res.writeHead(200, { "content-type": TYPES[extname(path).toLowerCase()] ?? "application/octet-stream", "content-length": info.size, "cache-control": "no-cache" });
    if (req.method === "HEAD") res.end(); else createReadStream(path).pipe(res);
  })).listen(port, () => console.log(`STREAM and the site: http://localhost:${port}/  (STREAM at /stream/)`));
}
