// Discover: sources stickers and GIFs from the web, builds a feed that refreshes
// once a day, and ranks candidates by how well they fit the existing library.

const { dot } = require("./smart");

const GIPHY_KEY = process.env.GIPHY_API_KEY || "";
const KLIPY_KEY = process.env.KLIPY_API_KEY || "";
const RATING = (process.env.PICKASTICKA_DISCOVER_RATING || "pg-13").toLowerCase();
const KLIPY_FILTERS = { g: "high", pg: "medium", "pg-13": "low", r: "off" };

const NOTO_INDEX_URL = "https://googlefonts.github.io/noto-emoji-animation/data/api.json";
const NOTO_ASSET_BASE = "https://fonts.gstatic.com/s/e/notoemoji/latest";

const POOL_SIZE = 50;
const SECTION_SIZE = 24;
const PICK_COUNT = 18;
const SEARCH_PAGE_SIZE = 24;
const SEARCH_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 12000;

const THEMES = [
  "celebrate", "facepalm", "thumbs up", "side eye", "good morning", "tired", "let's go",
  "nope", "thank you", "confused", "happy dance", "crying", "coffee", "mind blown",
  "awkward", "applause", "sleepy", "angry", "love", "shrug", "deal with it", "panic",
  "high five", "eye roll", "hype", "oops", "bye", "thinking", "shocked", "cozy", "chaos"
];

const providers = {
  giphy: {
    label: "GIPHY",
    hosts: ["giphy.com"],
    enabled: () => Boolean(GIPHY_KEY),
    async list(kind, { query, page, limit }) {
      const url = new URL(`https://api.giphy.com/v1/${kind === "sticker" ? "stickers" : "gifs"}/${query ? "search" : "trending"}`);
      url.searchParams.set("api_key", GIPHY_KEY);
      url.searchParams.set("limit", limit);
      url.searchParams.set("offset", (page - 1) * limit);
      url.searchParams.set("rating", RATING);
      if (query) {
        url.searchParams.set("q", query);
      }

      const body = await fetchJson(url);
      const pagination = body.pagination || {};
      return {
        items: (body.data || []).map((item) => normalizeGiphy(item, kind)).filter(Boolean),
        hasMore: (pagination.offset || 0) + (pagination.count || 0) < (pagination.total_count || 0)
      };
    }
  },
  klipy: {
    label: "KLIPY",
    hosts: ["klipy.com"],
    enabled: () => Boolean(KLIPY_KEY),
    async list(kind, { query, page, limit }) {
      const url = new URL(`https://api.klipy.com/api/v1/${encodeURIComponent(KLIPY_KEY)}/${kind === "sticker" ? "stickers" : "gifs"}/${query ? "search" : "trending"}`);
      url.searchParams.set("page", page);
      url.searchParams.set("per_page", limit);
      url.searchParams.set("customer_id", "pickasticka");
      url.searchParams.set("content_filter", KLIPY_FILTERS[RATING] || "low");
      if (query) {
        url.searchParams.set("q", query);
      }

      const body = await fetchJson(url);
      const data = body.data || {};
      return {
        items: (data.data || []).map((item) => normalizeKlipy(item, kind)).filter(Boolean),
        hasMore: Boolean(data.has_next)
      };
    }
  },
  noto: {
    label: "Noto Emoji",
    hosts: ["fonts.gstatic.com"],
    enabled: () => true
  }
};

function normalizeGiphy(item, kind) {
  const images = item.images || {};
  const small = images.fixed_width || {};
  const original = images.original || {};

  if (!item.id || !original.url || !small.url) {
    return null;
  }

  return {
    provider: "giphy",
    id: String(item.id),
    kind,
    title: cleanTitle(item.title) || kind,
    still: images.fixed_width_still?.url || null,
    preview: small.webp || small.url,
    original: original.url,
    width: Number(small.width) || null,
    height: Number(small.height) || null
  };
}

function normalizeKlipy(item, kind) {
  const file = item.file;
  if (!item.id || !file) {
    return null; // Ads and other non-media entries carry no file object.
  }

  const small = file.sm || file.md || file.hd || {};
  const large = file.hd || file.md || file.sm || {};
  const preview = small.webp || small.gif;
  const original = large.gif || large.webp;

  if (!preview?.url || !original?.url) {
    return null;
  }

  return {
    provider: "klipy",
    id: String(item.id),
    kind,
    title: cleanTitle(item.title) || kind,
    still: (small.png || small.jpg)?.url || null,
    preview: preview.url,
    original: original.url,
    width: Number(preview.width) || null,
    height: Number(preview.height) || null
  };
}

function normalizeNoto(icon) {
  const base = `${NOTO_ASSET_BASE}/${icon.codepoint}`;
  return {
    provider: "noto",
    id: icon.codepoint,
    kind: "sticker",
    title: notoTitle(icon),
    still: `${base}/emoji.svg`,
    preview: `${base}/512.webp`,
    original: `${base}/512.gif`,
    width: 512,
    height: 512
  };
}

function notoTitle(icon) {
  return (icon.tags || []).map((tag) => tag.replace(/:/g, "").replace(/-/g, " ")).join(", ") || "emoji";
}

function cleanTitle(title) {
  return String(title || "").replace(/\s+(GIF|Sticker)(\s+by\s+.+)?$/i, "").trim().slice(0, 120);
}

async function fetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    // Never echo the URL: provider keys travel in the query string or path.
    throw new Error(`${new URL(url).hostname} answered ${response.status}`);
  }
  return response.json();
}

function createDiscover({ smart, store, getLibraryVectors, hasSource }) {
  let notoIcons = null;
  let notoLoading = null;
  let feed = null;
  let building = null;
  let ranking = null;
  const searchCache = new Map();

  function mediaProviders() {
    return ["giphy", "klipy"].filter((name) => providers[name].enabled());
  }

  function feedKey() {
    return `${localDate()}|${mediaProviders().join(",") || "none"}|${smart.enabled ? "fit" : "plain"}`;
  }

  async function loadNoto() {
    if (notoIcons) {
      return notoIcons;
    }

    notoLoading ||= fetchJson(NOTO_INDEX_URL)
      .then((body) => {
        notoIcons = (body.icons || []).filter((icon) => icon.codepoint);
        return notoIcons;
      })
      .catch((error) => {
        console.error("Could not load the animated emoji index:", error.message);
        return [];
      })
      .finally(() => {
        notoLoading = null;
      });

    return notoLoading;
  }

  // Asks every configured provider and interleaves the answers so no single source dominates.
  async function listMedia(kind, options) {
    const results = await Promise.all(mediaProviders().map(async (name) => {
      try {
        return await providers[name].list(kind, options);
      } catch (error) {
        console.error(`Discover: ${name} ${kind} request failed:`, error.message);
        return { items: [], hasMore: false };
      }
    }));

    return {
      items: interleave(results.map((result) => result.items)),
      hasMore: results.some((result) => result.hasMore)
    };
  }

  async function getFeed() {
    const key = feedKey();

    if (feed?.key !== key) {
      const saved = store.get("discover-feed");
      if (saved?.key === key) {
        feed = saved;
      }
    }

    if (feed?.key !== key) {
      building ||= buildFeed(key).finally(() => {
        building = null;
      });
      await building;
    }

    if (feed.pending) {
      // Ranking downloads and embeds every candidate; it runs behind the response, never in front of it.
      ranking ||= rankFeed(feed)
        .catch((error) => console.error("Discover: ranking failed:", error.message))
        .finally(() => {
          ranking = null;
        });
    }

    return publicFeed(feed);
  }

  async function buildFeed(key) {
    const random = seededRandom(key.split("|")[0]);
    const theme = THEMES[Math.floor(random() * THEMES.length)];
    const options = { page: 1, limit: POOL_SIZE };
    const hasMedia = mediaProviders().length > 0;

    const [stickers, gifs, themeStickers, themeGifs, icons] = await Promise.all([
      hasMedia ? listMedia("sticker", options) : { items: [] },
      hasMedia ? listMedia("gif", options) : { items: [] },
      hasMedia ? listMedia("sticker", { ...options, query: theme, limit: 25 }) : { items: [] },
      hasMedia ? listMedia("gif", { ...options, query: theme, limit: 25 }) : { items: [] },
      loadNoto()
    ]);

    const emoji = shuffle(icons.slice(), random).slice(0, POOL_SIZE).map(normalizeNoto);

    const next = {
      key,
      date: key.split("|")[0],
      theme,
      pending: smart.enabled,
      pools: [
        { id: "trending-stickers", title: "Trending stickers", items: stickers.items },
        { id: "trending-gifs", title: "Trending GIFs", items: gifs.items },
        { id: "theme", title: `Today's mood: ${theme}`, items: interleave([themeStickers.items, themeGifs.items]) },
        { id: "emoji", title: "Animated emoji", items: emoji }
      ],
      picks: []
    };

    feed = next;
    store.set("discover-feed", next);
  }

  // Scores each candidate by its closeness to the stickers already in the library.
  async function rankFeed(target) {
    try {
      await smart.load();
      const library = getLibraryVectors();

      if (library.length > 0) {
        const candidates = dedupe(target.pools.flatMap((pool) => pool.items));
        const scored = [];

        await runLimited(candidates, 4, async (item) => {
          try {
            const response = await fetch(item.still || item.preview, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
            if (!response.ok) {
              return;
            }

            const vector = await smart.embedImage(Buffer.from(await response.arrayBuffer()));
            scored.push({ item, fit: fitScore(vector, library) });
          } catch {
            // A candidate that cannot be fetched or decoded simply is not ranked.
          }
        });

        scored.sort((a, b) => b.fit - a.fit);
        target.picks = scored.slice(0, PICK_COUNT).map(({ item }) => item);
      }
    } finally {
      target.pending = false;
      if (feed === target) {
        store.set("discover-feed", target);
      }
    }
  }

  function publicFeed(source) {
    const picked = new Set(source.picks.map(itemKey));
    const sections = [];

    if (source.picks.length > 0) {
      sections.push({ id: "picks", title: "Picked for your stash", note: "Closest matches to what you already keep", items: source.picks });
    }

    for (const pool of source.pools) {
      const items = pool.items.filter((item) => !picked.has(itemKey(item))).slice(0, SECTION_SIZE);
      if (items.length > 0) {
        sections.push({ id: pool.id, title: pool.title, items });
      }
    }

    return {
      date: source.date,
      theme: source.theme,
      pending: Boolean(source.pending),
      providers: status(),
      sections
    };
  }

  async function search(query, kind, page) {
    const cacheKey = `${kind}|${page}|${query.toLowerCase()}`;
    const cached = searchCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
      return cached.value;
    }

    const media = mediaProviders().length > 0
      ? await listMedia(kind, { query, page, limit: SEARCH_PAGE_SIZE })
      : { items: [], hasMore: false };

    let items = media.items;
    if (kind === "sticker" && page === 1) {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const emoji = (await loadNoto())
        .filter((icon) => {
          const haystack = `${notoTitle(icon)} ${(icon.categories || []).join(" ")}`.toLowerCase();
          return words.every((word) => haystack.includes(word));
        })
        .slice(0, 12)
        .map(normalizeNoto);
      items = interleave([items, emoji]);
    }

    const value = { items, hasMore: media.hasMore, providers: status() };
    searchCache.set(cacheKey, { value, expires: Date.now() + SEARCH_TTL_MS });
    if (searchCache.size > 200) {
      searchCache.delete(searchCache.keys().next().value);
    }

    return value;
  }

  function status() {
    return Object.entries(providers).map(([id, provider]) => ({
      id,
      label: provider.label,
      enabled: provider.enabled()
    }));
  }

  // Only ever download from the CDN of the provider the item claims to come from.
  function isAllowedDownload(providerName, url) {
    const provider = providers[providerName];
    if (!provider || !provider.enabled()) {
      return false;
    }

    try {
      const parsed = new URL(url);
      return parsed.protocol === "https:"
        && provider.hosts.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`));
    } catch {
      return false;
    }
  }

  function markOwned(result) {
    return {
      ...result,
      sections: result.sections?.map((section) => ({ ...section, items: section.items.map(withOwned) })),
      items: result.items?.map(withOwned)
    };
  }

  function withOwned(item) {
    return { ...item, stickerId: hasSource(item.provider, item.id) };
  }

  return {
    getFeed: async () => markOwned(await getFeed()),
    search: async (...args) => markOwned(await search(...args)),
    isAllowedDownload,
    status
  };
}

function fitScore(vector, library) {
  const top = [0, 0, 0];

  for (const other of library) {
    const score = dot(vector, other);
    if (score > top[2]) {
      top[2] = score;
      top.sort((a, b) => b - a);
    }
  }

  return (top[0] + top[1] + top[2]) / 3;
}

function itemKey(item) {
  return `${item.provider}:${item.id}`;
}

function dedupe(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = itemKey(item);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function interleave(lists) {
  const output = [];
  const longest = Math.max(0, ...lists.map((list) => list.length));

  for (let index = 0; index < longest; index += 1) {
    for (const list of lists) {
      if (index < list.length) {
        output.push(list[index]);
      }
    }
  }

  return dedupe(output);
}

async function runLimited(items, limit, worker) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor];
      cursor += 1;
      await worker(item);
    }
  }));
}

function localDate() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function seededRandom(seed) {
  let state = 2166136261;
  for (const char of seed) {
    state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  }

  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, random) {
  for (let index = list.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [list[index], list[swap]] = [list[swap], list[index]];
  }
  return list;
}

module.exports = { createDiscover, normalizeGiphy, normalizeKlipy, normalizeNoto };
