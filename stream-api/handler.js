// STREAM's small server, for /stream/api/*: a stream proxy, a stream probe, music search and trailers.
//
// Browsers can only play a stream with JavaScript (hls.js, mpegts.js) when the stream's server allows
// cross-origin requests, and most IPTV servers don't. /stream/api/proxy fetches the stream on the page's
// behalf, and rewrites HLS playlists so their segments, keys and variant playlists also come through it.
//
// This file uses only web-standard APIs (fetch, Request, Response, URL, streams), so the same code runs as a
// Netlify edge function (netlify/edge-functions/stream-api.js) and under Node (stream-api/node.js).
import * as music from "./music.js";
import * as trailer from "./trailer.js";

const ROOT = "/stream/api";
const USER_AGENT = "VLC/3.0.21 LibVLC/3.0.21"; // what the desktop app sent; some providers require it
const MAX_REDIRECTS = 8;

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const text = (message, status) => new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * Answers a request under /stream/api/. Options:
 *   allowPrivate  let the proxy reach loopback and private addresses (a tuner on the home network, in development)
 *   resolve       async (hostname) => string[] of IP addresses, so names that point at private addresses are refused too
 */
export async function handle(request, options = {}) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(ROOT + "/")) return text("Not found", 404);
  if (request.method !== "GET" && request.method !== "HEAD") return text("Method not allowed", 405);
  // The proxy is for STREAM's own pages: requests another site makes (an embed, a script) are refused.
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return text("Forbidden", 403);

  const route = url.pathname.slice(ROOT.length), q = url.searchParams;
  try {
    switch (route) {
      case "/health": return json({ ok: true, app: "STREAM", proxy: true });
      case "/proxy": return await proxy(request, url, options);
      case "/probe": return await probe(request, url, options);
      case "/music/search": return await musicAnswer(() => music.search(q.get("q") ?? ""), { error: "Search isn't available right now. Check the connection and try again." });
      case "/music/home": return await musicAnswer(async () => ({ sections: await music.home() }), { error: "Recommendations aren't available right now. Search still works if you're connected." });
      case "/music/collection": return await musicAnswer(async () => (await music.collection(q.get("id") ?? "")) ?? { error: "This list couldn't be opened. Check the connection and try again." }, { error: "This list couldn't be opened. Check the connection and try again." });
      case "/music/radio": return await musicAnswer(async () => ({ items: await music.radio(q.get("id") ?? "") }), { items: [] });
      case "/trailer": return await trailerAnswer(q.get("title") ?? "", q.get("year") ?? "");
      default: return text("Not found", 404);
    }
  } catch (error) {
    if (request.signal?.aborted) return text("", 499);
    throw error;
  }
}

async function musicAnswer(ask, fallback) {
  try { return json(await ask()); } catch { return json(fallback); }
}

// A movie's trailer: YouTube video ids, best first, which public/stream/trailer plays.
async function trailerAnswer(title, year) {
  try { return json({ ids: await trailer.find(title, year) }); } catch (error) { return json({ error: trailer.problem(error) }); }
}

// ---- Which addresses may be fetched ------------------------------------------------------------------------

function target(request, url) {
  let to;
  try { to = new URL(url.searchParams.get("url") ?? ""); } catch { return null; }
  if (to.protocol !== "http:" && to.protocol !== "https:") return null;
  if (to.host === url.host) return null; // don't let the proxy call itself
  return to;
}

/** False for loopback, private, link-local (cloud metadata), carrier-grade NAT, multicast and unspecified addresses. */
export function isPublicAddress(address) {
  let ip = address.replace(/^\[|\]$/g, "").toLowerCase();
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) ip = mapped[1];
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b, c] = v4.slice(1).map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && c === 0)
      || (a === 198 && (b === 18 || b === 19)));
  }
  if (!ip.includes(":")) return false; // not an address at all
  if (ip === "::" || ip === "::1") return false;
  if (ip.startsWith("::ffff:")) return false; // a mapped address written in hex
  const first = parseInt(ip.split(":")[0] || "0", 16);
  return !((first & 0xfe00) === 0xfc00 /* unique local */ || (first & 0xffc0) === 0xfe80 /* link-local */ || (first & 0xffc0) === 0xfec0 /* site-local */ || (first & 0xff00) === 0xff00 /* multicast */);
}

const isAddress = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");

async function allowed(to, options) {
  if (options.allowPrivate) return true;
  const host = to.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (isAddress(host)) return isPublicAddress(host);
  if (host === "localhost" || /\.(localhost|local|internal|lan|home|intranet)$/.test(host) || !host.includes(".")) return false;
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+))*$/.test(host)) return false; // numbers the network stack would read as an address
  if (!options.resolve) return true;
  try {
    const addresses = await options.resolve(host);
    return addresses.length > 0 && addresses.every(isPublicAddress);
  } catch { return false; }
}

class Refused extends Error {}

/** Fetches an address, following redirects itself so that each hop is checked. */
async function upstream(to, request, options, signal) {
  const headers = { "user-agent": USER_AGENT };
  const range = request.headers.get("range");
  if (range) headers.range = range;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await allowed(to, options))) throw new Refused("That address can't be reached from here.");
    const response = await fetch(to, { headers, redirect: "manual", signal });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location) return { response, finalUrl: to };
    await response.body?.cancel().catch(() => {});
    let next;
    try { next = new URL(location, to); } catch { throw new Refused("The address redirected somewhere unreadable."); }
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new Refused("The address redirected somewhere that can't be proxied.");
    to = next;
  }
  throw new Refused("Too many redirects.");
}

// ---- /proxy ------------------------------------------------------------------------------------------------

const isPlaylistType = (type) => /mpegurl/i.test(type);
const isMediaType = (type) => /^video\//i.test(type) || (/^audio\//i.test(type) && !isPlaylistType(type));

async function proxy(request, url, options) {
  const to = target(request, url);
  if (!to) return text("Only absolute http/https addresses can be proxied.", 400);
  let response, finalUrl; // relative playlist entries resolve against the redirected address
  try { ({ response, finalUrl } = await upstream(to, request, options, request.signal)); }
  catch (error) {
    if (request.signal?.aborted) throw error;
    return text("Upstream unavailable: " + (error instanceof Refused ? error.message : "the address didn't answer."), 502);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const headers = new Headers({ "cache-control": "no-store" });
  let rewrite = url.searchParams.get("hls") === "1" && response.ok && !isMediaType(contentType);
  let body = response.body, head = new Uint8Array(0);
  if (rewrite && !isPlaylistType(contentType) && !/\.m3u8$/i.test(finalUrl.pathname)) {
    // Unlabeled (octet-stream, text/plain): look at the first bytes before deciding.
    ({ head, body } = await peek(response.body, 7));
    rewrite = new TextDecoder().decode(head).startsWith("#EXTM3U");
  }
  if (rewrite) {
    const playlist = await new Response(body).text();
    headers.set("content-type", "application/vnd.apple.mpegurl");
    return new Response(rewritePlaylist(playlist, finalUrl), { status: response.status, headers });
  }
  if (contentType) headers.set("content-type", contentType);
  // fetch has already undone any compression, so the upstream's length only holds when there was none.
  const length = response.headers.get("content-length");
  if (length && head.length === 0 && !response.headers.get("content-encoding")) headers.set("content-length", length);
  for (const name of ["content-range", "accept-ranges"]) {
    const value = response.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(request.method === "HEAD" ? null : body, { status: response.status, headers });
}

/** Reads the first bytes of a stream, and returns them with a stream that still delivers everything. */
async function peek(stream, count) {
  if (!stream) return { head: new Uint8Array(0), body: null };
  const reader = stream.getReader();
  const chunks = []; let size = 0, done = false;
  while (size < count && !done) {
    const part = await reader.read();
    if (part.done) done = true; else { chunks.push(part.value); size += part.value.length; }
  }
  const all = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.length; }
  const body = new ReadableStream({
    start(controller) { if (all.length) controller.enqueue(all); if (done) controller.close(); },
    async pull(controller) {
      const part = await reader.read();
      if (part.done) controller.close(); else controller.enqueue(part.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return { head: all.slice(0, count), body };
}

function proxied(base, reference) {
  let absolute;
  try { absolute = new URL(reference.trim(), base); } catch { return reference; }
  return absolute.protocol === "http:" || absolute.protocol === "https:" ? `${ROOT}/proxy?hls=1&url=${encodeURIComponent(absolute.href)}` : reference;
}

export function rewritePlaylist(playlist, base) {
  return playlist.split("\n").map((raw) => {
    const line = raw.replace(/\r$/, ""), trimmed = line.trim();
    if (trimmed.length === 0) return line;
    if (trimmed.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${proxied(base, uri)}"`);
    return proxied(base, trimmed);
  }).join("\n") + "\n";
}

// ---- /probe ------------------------------------------------------------------------------------------------

// Reads the first bytes of a stream to tell the page which player to use when the address doesn't say.
async function probe(request, url, options) {
  const to = target(request, url);
  if (!to) return json({ ok: false, kind: "unknown" }, 400);
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 15000);
  request.signal?.addEventListener("abort", () => timeout.abort(), { once: true });
  try {
    const { response } = await upstream(to, request, options, timeout.signal);
    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!response.ok) { await response.body?.cancel().catch(() => {}); return json({ ok: false, status: response.status, contentType: type, kind: "unknown" }); }
    const { head, body } = await peek(response.body, 400);
    await body?.cancel().catch(() => {});
    return json({ ok: true, status: response.status, contentType: type, kind: sniff(head, type) });
  } catch {
    return json({ ok: false, status: 0, contentType: "", kind: "unknown" });
  } finally { clearTimeout(timer); }
}

export function sniff(b, type) {
  const ascii = Array.from(b, (c) => String.fromCharCode(c)).join("");
  if (ascii.replace(/^(\xEF\xBB\xBF)?[ \r\n]*/, "").startsWith("#EXTM3U") || isPlaylistType(type)) return "hls";
  if (b.length >= 189 && b[0] === 0x47 && b[188] === 0x47) return "mpegts";
  if (type.toLowerCase() === "video/mp2t") return "mpegts";
  if (ascii.startsWith("FLV")) return "flv";
  if (b.length >= 8 && ["ftyp", "moov", "free", "mdat"].includes(ascii.slice(4, 8))) return "native";
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "native"; // Matroska / WebM
  if (ascii.startsWith("ID3") || ascii.startsWith("OggS") || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "native"; // MP3, AAC (ADTS), Ogg
  if (type.startsWith("video/") || type.startsWith("audio/")) return "native";
  return "unknown";
}
