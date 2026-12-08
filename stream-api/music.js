// Finds music for STREAM's Music section through YouTube Music's own search and listings (the ones its site
// uses), with no sign-in: songs, playlists and albums for a search, what is in a playlist or album, songs that
// go with a song, and what the home screen recommends (trending songs, charts, popular playlists, new albums).
// A page can't ask YouTube Music for these itself, so the server does. Web-standard APIs only.
const API = "https://music.youtube.com/youtubei/v1/";
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/, COLLECTION_ID = /^(VL|MPREb_)[A-Za-z0-9_-]{5,80}$/, THUMB_SIZE = /=w\d+-h\d+[^/]*$/,
  TIME = /^(\d+:)?\d+:\d\d$/, COUNT = /\b(views?|plays?|subscribers?|likes?)$/i;

async function ask(endpoint, fields) {
  const response = await fetch(API + endpoint + "?prettyPrint=false", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
      origin: "https://music.youtube.com",
    },
    body: JSON.stringify({ context: { client: { clientName: "WEB_REMIX", clientVersion: "1.20241106.01.00", hl: "en" } }, ...fields }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** Songs, playlists and albums matching a search. Throws when the song search can't be reached; playlists and albums are simply empty then. */
export async function search(query) {
  query = query.trim();
  if (query.length === 0 || query.length > 200) return { items: [], playlists: [], albums: [] };
  // Each filter asks for one kind of result.
  const filtered = async (filter, read) => [...find(await ask("search", { query, params: filter }), "musicResponsiveListItemRenderer")].map(read).filter(Boolean);
  const collections = (filter) => filtered(filter, collectionFromListItem).catch(() => []);
  const [items, playlists, albums] = await Promise.all([
    filtered("EgWKAQIIAWoKEAkQBRAKEAMQBA==", (item) => trackFromListItem(item)),
    collections("Eg-KAQwIABAAGAAgACgBMABqChAEEAMQCRAFEAo="),
    collections("EgWKAQIYAWoMEA4QChADEAQQCRAF"),
  ]);
  return { items, playlists, albums };
}

/** Songs that go with one song: what plays on when the queue runs out, and "Start radio". */
export async function radio(id) {
  const items = [];
  if (!VIDEO_ID.test(id)) return items;
  const doc = await ask("next", { videoId: id, playlistId: "RDAMVM" + id, isAudioOnly: true });
  for (const item of find(doc, "playlistPanelVideoRenderer")) {
    const song = str(item, "videoId"), title = runs(item.title);
    if (!VIDEO_ID.test(song) || song === id || title.length === 0) continue;
    const { artist, album } = byline(runs(item.longBylineText));
    items.push(track(song, title, artist, album, runs(item.lengthText), thumb(item)));
  }
  return items;
}

/** A playlist's or an album's songs (the first hundred of a long playlist), or null if there is no such thing. */
export async function collection(id) {
  if (!COLLECTION_ID.test(id)) return null;
  const doc = await ask("browse", { browseId: id });
  const header = first(find(doc, "musicResponsiveHeaderRenderer"));
  if (!isObject(header)) return null;
  const title = runs(header.title), artist = runs(header.straplineTextOne), cover = thumb(header);
  const subtitle = [artist, runs(header.subtitle), runs(header.secondSubtitle)].filter((p) => p.length > 0).join(" • ");
  const shelf = first(find(doc, "musicPlaylistShelfRenderer")) ?? first(find(doc, "musicShelfRenderer"));
  // An album's songs carry neither its name nor its cover.
  const album = id.startsWith("MPREb_");
  const tracks = isObject(shelf)
    ? [...find(shelf, "musicResponsiveListItemRenderer")].map((item) => trackFromListItem(item, artist, album ? title : "", cover)).filter(Boolean)
    : [];
  return { id, title, subtitle, thumb: cover, tracks };
}

let homeSections = [], homeLoaded = 0, homeLoading = null;
/** The home screen's rows: trending songs first, then popular playlists, charts and new albums. Kept for half an hour. */
export function home() {
  if (homeSections.length > 0 && Date.now() - homeLoaded < 30 * 60 * 1000) return Promise.resolve(homeSections);
  homeLoading ??= loadHome().finally(() => { homeLoading = null; });
  return homeLoading;
}
async function loadHome() {
  const page = async (id) => {
    try {
      const sections = [];
      for (const shelf of find(await ask("browse", { browseId: id }), "musicCarouselShelfRenderer")) {
        const title = shelf.header ? first([...find(shelf.header, "title")].map(runs)) ?? "" : "";
        const rows = [...find(shelf, "musicResponsiveListItemRenderer")], cards = [...find(shelf, "musicTwoRowItemRenderer")];
        const songs = [...rows.map((item) => trackFromListItem(item)), ...cards.map(trackFromCard)].filter(Boolean);
        const collections = [...rows.map(collectionFromListItem), ...cards.map(collectionFromCard)].filter(Boolean);
        if (title.length === 0) continue;
        if (songs.length >= 3) sections.push({ title, songs, collections: [] });
        else if (collections.length >= 3) sections.push({ title, songs: [], collections });
      }
      return sections;
    } catch { return null; }
  };
  const pages = await Promise.all([page("FEmusic_explore"), page("FEmusic_home"), page("FEmusic_charts")]);
  if (pages.every((p) => p === null)) throw new Error("The music listings couldn't be reached.");
  const name = (title) => ({ "Video charts": "Charts", Genres: "Top charts by genre" })[title] ?? title;
  const seen = new Set(), all = [];
  for (const section of pages.filter(Boolean).flat()) {
    const title = name(section.title);
    if (seen.has(title)) continue;
    seen.add(title); all.push({ ...section, title });
  }
  // Trending songs, then playlists and charts, then albums, then the other rows of songs.
  const rank = (s) => (s.title === "Trending" ? 0 : s.songs.length > 0 ? 3 : s.collections[0].id.startsWith("VL") ? 1 : 2);
  const ordered = all.map((s, i) => [s, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([s]) => s);
  if (ordered.length > 0) { homeSections = ordered; homeLoaded = Date.now(); }
  return ordered;
}

// ---- Reading YouTube Music's answers ------------------------------------------------------------------------
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const first = (iterable) => { for (const value of iterable) return value; return undefined; };
const track = (id, title, artist, album, duration, thumb) => ({ id, title, artist, album, duration, thumb });

/** Every value stored under a name, anywhere inside (but not inside another value of that name). */
function* find(element, name) {
  if (Array.isArray(element)) { for (const child of element) yield* find(child, name); }
  else if (isObject(element))
    for (const [key, value] of Object.entries(element)) {
      if (key === name) yield value; else yield* find(value, name);
    }
}
const str = (element, name) => (isObject(element) && typeof element[name] === "string" ? element[name] : "");
const runs = (text) => (isObject(text) && Array.isArray(text.runs) ? text.runs.map((r) => (typeof r?.text === "string" ? r.text : "")).join("") : "");
const columns = (item, name) => (Array.isArray(item?.[name]) ? item[name].map((c) => first([...find(c, "text")].map(runs)) ?? "") : []);

// "Artist • Album • 3:45" (search), "Artist • Album • 2013" (radio) or "Artist • 4M views" (trending); all but the artist may be missing.
function byline(text) {
  const parts = text.split(" • ").map((p) => p.trim()).filter((p) => p.length > 0);
  let duration = "";
  if (parts.length > 1 && TIME.test(parts.at(-1))) duration = parts.pop();
  else if (parts.length > 2 && /^\d{4}$/.test(parts.at(-1))) parts.pop();
  if (parts.length > 1 && COUNT.test(parts.at(-1))) parts.pop();
  return { artist: parts[0] ?? "", album: parts[1] ?? "", duration };
}
function thumb(item) {
  const holder = item.thumbnail ?? item.thumbnailRenderer;
  let url = "";
  if (isObject(holder))
    for (const list of find(holder, "thumbnails"))
      if (Array.isArray(list)) for (const t of list) { const u = str(t, "url"); if (u.startsWith("https://")) url = u; }
  return url.replace(THUMB_SIZE, "=w300-h300-l90-rj");
}
const browseId = (item) => str(item?.navigationEndpoint?.browseEndpoint, "browseId");

// A row of a list: a song when it names a video to play.
function trackFromListItem(item, artistIfMissing = "", albumIfMissing = "", thumbIfMissing = "") {
  const id = str(item.playlistItemData, "videoId"), texts = columns(item, "flexColumns");
  if (!VIDEO_ID.test(id) || texts.length === 0 || texts[0].length === 0) return null;
  let { artist, album, duration } = byline(texts[1] ?? "");
  if (album.length === 0 && texts.length > 2 && texts[2].length > 0 && !COUNT.test(texts[2])) album = texts[2];
  if (duration.length === 0) duration = columns(item, "fixedColumns").find((t) => TIME.test(t)) ?? "";
  return track(id, texts[0], artist || artistIfMissing, album || albumIfMissing, duration, thumb(item) || thumbIfMissing);
}
// …and a playlist or an album when it opens one.
function collectionFromListItem(item) {
  const id = browseId(item), texts = columns(item, "flexColumns");
  if (!COLLECTION_ID.test(id) || texts.length === 0 || texts[0].length === 0) return null;
  return { id, title: texts[0], subtitle: texts[1] ?? "", thumb: thumb(item) };
}
// The same for a card of a carousel.
function collectionFromCard(card) {
  const id = browseId(card), title = runs(card.title);
  if (!COLLECTION_ID.test(id) || title.length === 0) return null;
  return { id, title, subtitle: runs(card.subtitle), thumb: thumb(card) };
}
function trackFromCard(card) {
  const id = str(card?.navigationEndpoint?.watchEndpoint, "videoId"), title = runs(card.title);
  if (!VIDEO_ID.test(id) || title.length === 0) return null;
  return track(id, title, byline(runs(card.subtitle)).artist, "", "", thumb(card));
}
