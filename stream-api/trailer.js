// Finds a movie's trailer through YouTube's own search, with no key or sign-in: STREAM's TrailerFinder.cs in
// JavaScript. Web-standard APIs only.
const API = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/, PREFIX = /^[A-Z]{2,3}\s+-\s+/, END_YEAR = /^(.+?)\s+((?:19|20)\d{2})$/,
  NOT_IT = /\b(modern|fan|fanmade|concept|parody|reaction|review|recut|re-?imagined|lego|game|gameplay|explained|breakdown|honest|ai|soundtrack|behind|scene|clip|full movie)\b/gi,
  KNOWN = /movieclips|trailers|pictures|studios?|warner|disney|pixar|universal|paramount|sony|lionsgate|a24|netflix|kinocheck|focus features|mgm|20th century|dreamworks/i,
  SEQUEL = /^(?:part|chapter|vol|volume)?\s*(?:[2-9]|ii|iii|iv|v|vi|vii|viii|two|three|four)\b/;
const yearsIn = (text) => text.match(/\b(?:19|20)\d{2}\b/g) ?? [];
const found = new Map();

export class SearchError extends Error { constructor(status) { super("HTTP " + status); this.status = status; } }

/** Video ids of the likeliest trailers, best first, or none. Throws when the search can't be reached or read. */
export async function find(title, year) {
  title = title.trim(); year = yearsIn(year)[0] ?? "";
  if (title.length === 0 || title.length > 200) return [];
  const dated = year ? null : title.match(END_YEAR);
  if (dated) [, title, year] = dated;
  const key = title + "|" + year;
  if (found.has(key)) return found.get(key);
  let ids = choose(await search(title, year), title, year);
  // A language tag some playlists put before the title ("EN - Heat").
  if (ids.length === 0 && PREFIX.test(title)) { const bare = title.replace(PREFIX, ""); ids = choose(await search(bare, year), bare, year); }
  if (found.size > 500) found.clear();
  found.set(key, ids);
  return ids;
}

/** What to tell the viewer when find() throws. */
export const problem = (error) => error?.status === 403 || error?.status === 429
  ? "YouTube isn't accepting searches from this site right now. Try the trailer again later."
  : "The trailer couldn't be looked up. Check the connection and try again.";

async function search(title, year) {
  const response = await fetch(API, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    },
    body: JSON.stringify({
      context: { client: { clientName: "WEB", clientVersion: "2.20241106.01.00", hl: "en" } },
      query: [title, year, "official trailer"].filter(Boolean).join(" "),
      params: "EgIQAQ==", // videos only
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new SearchError(response.status);
  const videos = []; collect(await response.json(), videos);
  return videos;
}
function collect(at, videos) {
  if (Array.isArray(at)) { for (const item of at) collect(item, videos); return; }
  if (at === null || typeof at !== "object") return;
  for (const [name, v] of Object.entries(at)) {
    if (name !== "videoRenderer") { collect(v, videos); continue; }
    if (VIDEO_ID.test(v?.videoId ?? "")) videos.push({ id: v.videoId, title: runs(v.title), channel: runs(v.ownerText), seconds: seconds(v.lengthText?.simpleText) });
  }
}
const runs = (text) => (Array.isArray(text?.runs) ? text.runs.map((r) => r?.text ?? "").join("") : "");
function seconds(length) {
  const parts = (length ?? "").split(":");
  return parts.every((p) => /^\d+$/.test(p)) ? parts.reduce((total, p) => total * 60 + Number(p), 0) : 0;
}

/** The results that are a trailer of this very film, best first. */
export function choose(videos, title, year) {
  const wanted = plain(title);
  if (wanted.length === 0) return [];
  const scored = [];
  videos.forEach((v, i) => {
    const name = plain(v.title), padded = ` ${name} `, trailer = / trailers? /.test(padded);
    if ((!trailer && !padded.includes(" teaser ")) || v.seconds < 20 || v.seconds > 420) return;
    // The title as a phrase, or at least all of its words ("Star Wars: Episode IV - A New Hope").
    const at = padded.indexOf(` ${wanted} `);
    if (at < 0 && !wanted.split(" ").every((w) => padded.includes(` ${w} `))) return;
    let score = -3 * i + (trailer ? 20 : 0) + (at >= 0 ? 15 : 0);
    if (padded.includes(" official ")) score += 10;
    if (KNOWN.test(v.channel)) score += 8;
    if ((v.title.match(NOT_IT) ?? []).some((m) => at < 0 || !` ${wanted} `.includes(` ${plain(m)} `))) score -= 50;
    if (at >= 0 && SEQUEL.test(padded.slice(at + wanted.length + 2))) score -= 60;
    const years = yearsIn(name).filter((y) => !` ${wanted} `.includes(` ${y} `));
    // Another year is another film of the same name (a year either side is a release date elsewhere).
    if (year && years.length) score += years.includes(year) ? 30 : years.some((y) => Math.abs(y - year) <= 1) ? 0 : -100;
    if (score > -40) scored.push({ id: v.id, score });
  });
  return [...new Set(scored.sort((a, b) => b.score - a.score).map((s) => s.id))].slice(0, 5);
}
// Lower case words without accents or punctuation.
const plain = (text) => text.replaceAll("&", " and ").replace(/['’]/g, "").normalize("NFD").replace(/\p{Mn}/gu, "").replace(/[^\p{L}\p{Nd}]/gu, " ").toLowerCase().trim().split(/\s+/).join(" ");
