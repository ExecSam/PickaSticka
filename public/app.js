const $ = (selector) => document.querySelector(selector);

const searchInput = $("#search");
const fileInput = $("#file-input");
const libraryGrid = $("#library-grid");
const libraryEmpty = $("#library-empty");
const resultNote = $("#result-note");
const webSearchButton = $("#web-search");
const discoverBody = $("#discover-body");
const attribution = $("#attribution");
const dropOverlay = $("#drop-overlay");
const toastEl = $("#toast");
const detail = $("#detail");

const EAGER_IMAGE_COUNT = 18;
const THUMBNAIL_DIMENSION = 320;
const SMART_SEARCH_DELAY = 220;
const WEB_SEARCH_DELAY = 400;
const WARMUP_RETRY_MS = 3000;
const FEED_POLL_MS = 5000;

const state = {
  stickers: [],
  loaded: false,
  byId: new Map(),
  view: location.hash === "#discover" ? "discover" : "library",
  kind: "all",
  sort: "used",
  query: "",
  smart: null, // { query, ready, results } from the look-based search
  similar: null, // { sticker, ids } while showing "find similar" results
  detailSticker: null
};

const cards = new Map();
const previews = new WeakMap();
let createdCards = 0;
let discoverRun = 0;
let toastTimer;
let smartTimer;
let webTimer;

// Devices without hover play animated previews while they are on screen instead.
const autoplay = window.matchMedia("(hover: none)").matches
  ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
      previews.get(entry.target)?.[entry.isIntersecting ? "play" : "stop"]();
    }
  }, { threshold: 0.6 })
  : null;

registerImageCache();
bindEvents();
setView(state.view);
loadStickers();

function bindEvents() {
  $("#add-button").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    await uploadFiles(fileInput.files);
    fileInput.value = "";
  });

  document.addEventListener("paste", async (event) => {
    const files = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
    if (files.length === 0) {
      return;
    }

    event.preventDefault();
    await uploadFiles(files);
  });

  window.addEventListener("dragenter", (event) => {
    if (event.dataTransfer?.types.includes("Files")) {
      dropOverlay.hidden = false;
    }
  });
  dropOverlay.addEventListener("dragover", (event) => event.preventDefault());
  dropOverlay.addEventListener("dragleave", () => {
    dropOverlay.hidden = true;
  });
  dropOverlay.addEventListener("drop", async (event) => {
    event.preventDefault();
    dropOverlay.hidden = true;
    await uploadFiles(event.dataTransfer.files);
  });

  searchInput.addEventListener("input", () => {
    state.query = searchInput.value.trim();
    state.similar = null;
    refreshForQuery();
  });
  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && searchInput.value) {
      searchInput.value = "";
      searchInput.dispatchEvent(new Event("input"));
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "/" && !event.target.closest("input, textarea, select")) {
      event.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  });

  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => setView(tab.dataset.view));
  }

  for (const button of document.querySelectorAll(".segmented button")) {
    button.addEventListener("click", () => {
      state.kind = button.dataset.kind;
      for (const other of document.querySelectorAll(".segmented button")) {
        other.setAttribute("aria-pressed", String(other === button));
      }
      renderLibrary();
    });
  }

  $("#sort").addEventListener("change", (event) => {
    state.sort = event.target.value;
    renderLibrary();
  });

  libraryGrid.addEventListener("click", (event) => {
    const sticker = state.byId.get(Number(event.target.closest(".card")?.dataset.id));
    if (!sticker) {
      return;
    }

    if (event.target.closest(".card-more")) {
      openDetail(sticker);
    } else {
      copySticker(sticker);
    }
  });
  libraryGrid.addEventListener("contextmenu", (event) => {
    const sticker = state.byId.get(Number(event.target.closest(".card")?.dataset.id));
    if (sticker) {
      event.preventDefault();
      openDetail(sticker);
    }
  });

  resultNote.addEventListener("click", (event) => {
    if (event.target.closest("button")) {
      state.similar = null;
      renderLibrary();
    }
  });

  webSearchButton.addEventListener("click", () => setView("discover"));

  detail.addEventListener("click", onDetailAction);
  $("#detail-name").addEventListener("change", renameDetailSticker);
  $("#detail-name").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.target.blur();
    }
  });
}

/* ---------- Library ---------- */

async function loadStickers() {
  try {
    const data = await api("/api/stickers");
    state.stickers = data.stickers || [];
    state.byId = new Map(state.stickers.map((sticker) => [sticker.id, sticker]));
    state.loaded = true;
    renderLibrary();
  } catch (error) {
    toast(`Could not load your library: ${error.message}`, true);
  }
}

function refreshForQuery() {
  clearTimeout(smartTimer);
  clearTimeout(webTimer);

  if (state.view === "library") {
    renderLibrary();
    if (state.query) {
      smartTimer = setTimeout(runSmartSearch, SMART_SEARCH_DELAY);
    }
  } else {
    webTimer = setTimeout(renderDiscover, state.query ? WEB_SEARCH_DELAY : 0);
  }
}

async function runSmartSearch() {
  const query = state.query;
  if (!query || state.view !== "library") {
    return;
  }

  try {
    const data = await api(`/api/search?q=${encodeURIComponent(query)}`);
    if (query !== state.query) {
      return;
    }

    state.smart = { query, ready: data.ready, results: data.results || [] };
    renderLibrary();

    if (!data.ready) {
      smartTimer = setTimeout(runSmartSearch, WARMUP_RETRY_MS);
    }
  } catch {
    // Name matches still work without the look-based results.
  }
}

function visibleStickers() {
  const kinds = {
    all: () => true,
    still: (sticker) => !sticker.animated,
    animated: (sticker) => Boolean(sticker.animated)
  };
  const pool = state.stickers.filter(kinds[state.kind]);

  if (state.similar) {
    const order = new Map(state.similar.ids.map((id, index) => [id, index]));
    const matches = pool.filter((sticker) => order.has(sticker.id)).sort((a, b) => order.get(a.id) - order.get(b.id));
    return { list: matches, byName: 0, byLook: matches.length };
  }

  const sorted = sortStickers(pool);
  if (!state.query) {
    return { list: sorted, byName: 0, byLook: 0 };
  }

  const query = state.query.toLowerCase();
  const byName = sorted.filter((sticker) => sticker.originalName.toLowerCase().includes(query));
  const named = new Set(byName.map((sticker) => sticker.id));
  const allowed = new Set(pool.map((sticker) => sticker.id));
  const byLook = state.smart?.query === state.query
    ? state.smart.results.filter(({ id }) => allowed.has(id) && !named.has(id)).map(({ id }) => state.byId.get(id))
    : [];

  return { list: [...byName, ...byLook], byName: byName.length, byLook: byLook.length };
}

function sortStickers(list) {
  const sorters = {
    used: (a, b) => b.copyCount - a.copyCount,
    new: (a, b) => b.id - a.id,
    name: (a, b) => a.originalName.localeCompare(b.originalName, undefined, { numeric: true })
  };
  return [...list].sort(sorters[state.sort]);
}

function renderLibrary() {
  const { list, byName, byLook } = visibleStickers();

  libraryGrid.replaceChildren(...list.map(cardFor));
  $("#library-count").textContent = state.stickers.length || "";

  renderResultNote(byName, byLook);

  const isEmpty = state.loaded && list.length === 0;
  libraryEmpty.hidden = !isEmpty;
  if (isEmpty) {
    const hasLibrary = state.stickers.length > 0;
    $("#library-empty-title").textContent = hasLibrary ? "Nothing matches" : "Your library is empty";
    $("#library-empty-text").textContent = hasLibrary
      ? "Try describing what the sticker looks like, or change the filter."
      : "Drop images or a zip anywhere on this page, paste one from your clipboard, or pick some from Discover.";
  }

  webSearchButton.hidden = !state.query || Boolean(state.similar);
  webSearchButton.textContent = `Search the web for “${state.query}”`;
}

function renderResultNote(byName, byLook) {
  resultNote.hidden = !state.query && !state.similar;
  resultNote.replaceChildren();

  if (state.similar) {
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "link-button";
    clear.textContent = "Show everything";
    resultNote.append(`${byLook} similar to “${state.similar.sticker.originalName}”. `, clear);
    return;
  }

  if (!state.query) {
    return;
  }

  const smart = state.smart?.query === state.query ? state.smart : null;
  const parts = [`${byName} by name`];
  if (smart?.ready) {
    parts.push(`${byLook} by look`);
  } else if (smart) {
    parts.push("look-based search is still warming up");
  } else {
    parts.push("checking looks…");
  }
  resultNote.textContent = parts.join(", ");
}

function cardFor(sticker) {
  let card = cards.get(sticker.id);
  if (card) {
    return card;
  }

  const thumbnail = thumbnailUrl(sticker);
  card = buildCard({
    title: sticker.originalName,
    still: thumbnail,
    preview: animatedUrl(sticker),
    animated: Boolean(sticker.animated),
    eager: createdCards < EAGER_IMAGE_COUNT
  });
  card.dataset.id = sticker.id;
  card.querySelector(".card-main").title = `Copy ${sticker.originalName}`;

  const more = document.createElement("button");
  more.type = "button";
  more.className = "card-more";
  more.setAttribute("aria-label", `Options for ${sticker.originalName}`);
  more.textContent = "⋯";

  const count = document.createElement("span");
  count.className = "badge badge-count";
  card.append(count, more);
  updateCount(card, sticker);

  createdCards += 1;
  cards.set(sticker.id, card);
  return card;
}

function buildCard({ title, still, preview, animated, eager = false, external = false }) {
  const card = document.createElement("div");
  card.className = "card";

  const main = document.createElement("button");
  main.type = "button";
  main.className = "card-main";

  const img = document.createElement("img");
  img.className = "art";
  img.width = THUMBNAIL_DIMENSION;
  img.height = THUMBNAIL_DIMENSION;
  img.decoding = "async";
  img.draggable = false;
  img.loading = eager ? "eager" : "lazy";
  img.fetchPriority = eager ? "high" : "low";
  if (external) {
    img.referrerPolicy = "no-referrer";
  }
  img.alt = title;
  img.src = still || preview;

  main.append(img);
  card.append(main);

  if (animated) {
    const badge = document.createElement("span");
    badge.className = "badge badge-gif";
    badge.textContent = "GIF";
    card.append(badge);
  }

  if (still && preview && preview !== still) {
    attachPreview(card, img, still, preview);
  }

  return card;
}

// Shows the still frame until the card is hovered or focused, then swaps in the animation.
function attachPreview(card, img, still, preview) {
  let wanted = false;

  const controls = {
    play() {
      if (wanted) {
        return;
      }

      wanted = true;
      const loader = new Image();
      loader.referrerPolicy = img.referrerPolicy;
      loader.src = preview;
      loader.decode().then(() => {
        if (wanted) {
          img.src = preview;
        }
      }).catch(() => {});
    },
    stop() {
      wanted = false;
      img.src = still;
    }
  };

  previews.set(card, controls);
  card.addEventListener("pointerenter", controls.play);
  card.addEventListener("pointerleave", controls.stop);
  card.addEventListener("focusin", controls.play);
  card.addEventListener("focusout", controls.stop);
  autoplay?.observe(card);
}

function updateCount(card, sticker) {
  const count = card.querySelector(".badge-count");
  count.hidden = sticker.copyCount === 0;
  count.textContent = `${sticker.copyCount}×`;
  count.title = `Copied ${sticker.copyCount} time${sticker.copyCount === 1 ? "" : "s"}`;
}

function thumbnailUrl(sticker) {
  return sticker.thumbnailFilename
    ? `/thumbs/${encodeURIComponent(sticker.thumbnailFilename)}`
    : fileUrl(sticker);
}

function animatedUrl(sticker) {
  if (!sticker.animated) {
    return null;
  }

  return sticker.previewFilename ? `/thumbs/${encodeURIComponent(sticker.previewFilename)}` : fileUrl(sticker);
}

function fileUrl(sticker) {
  return `/stickers/${encodeURIComponent(sticker.filename)}`;
}

// Animated stickers are shared as a link: browsers cannot put a GIF on the clipboard as an image.
function shareUrl(sticker) {
  return sticker.sourceUrl || new URL(fileUrl(sticker), location.origin).href;
}

/* ---------- Copying ---------- */

async function copySticker(sticker, { still = false } = {}) {
  try {
    if (sticker.animated && !still) {
      await copyLink(sticker);
      toast("GIF link copied. Paste it into your chat.");
    } else {
      const copiedImage = await copyImage(sticker);
      toast(copiedImage ? "Copied" : "Link copied");
    }
  } catch (error) {
    toast(`Could not copy: ${error.message}`, true);
    return;
  }

  try {
    const data = await api(`/api/stickers/${sticker.id}/copy`, { method: "POST" });
    sticker.copyCount = data.copyCount;
    const card = cards.get(sticker.id);
    if (card) {
      updateCount(card, sticker);
    }
  } catch {
    // The copy itself worked; a missed count is not worth interrupting for.
  }
}

async function copyLink(sticker) {
  const url = shareUrl(sticker);

  if (!navigator.clipboard?.write || !window.ClipboardItem) {
    await navigator.clipboard.writeText(url);
    return;
  }

  const html = `<img src="${escapeAttribute(url)}" alt="${escapeAttribute(sticker.originalName)}">`;
  await navigator.clipboard.write([
    new ClipboardItem({
      "text/plain": new Blob([url], { type: "text/plain" }),
      "text/html": new Blob([html], { type: "text/html" })
    })
  ]);
}

async function copyImage(sticker) {
  if (!navigator.clipboard?.write || !window.ClipboardItem) {
    await navigator.clipboard.writeText(shareUrl(sticker));
    return false;
  }

  // Handing the clipboard a promise keeps the write inside the click, which Safari insists on.
  await navigator.clipboard.write([
    new ClipboardItem({ "image/png": fetchAsPng(fileUrl(sticker)) })
  ]);
  return true;
}

async function fetchAsPng(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error("the sticker file is missing.");
  }

  const blob = await response.blob();
  if (blob.type === "image/png") {
    return blob;
  }

  const bitmapUrl = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = bitmapUrl;
    await image.decode();

    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext("2d").drawImage(image, 0, 0);

    return await new Promise((resolve, reject) => {
      canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("the sticker could not be converted."))), "image/png");
    });
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

/* ---------- Adding ---------- */

async function uploadFiles(files) {
  const fileList = [...files];
  if (fileList.length === 0) {
    return;
  }

  const body = new FormData();
  fileList.forEach((file) => body.append("stickers", file, file.name || `pasted-sticker-${Date.now()}.png`));
  toast(`Adding ${fileList.length} file${fileList.length === 1 ? "" : "s"}…`, false, true);

  try {
    const data = await api("/api/upload", { method: "POST", body });
    const skipped = data.skipped?.length ? `, ${data.skipped.length} skipped` : "";
    toast(`${data.imported.length} added${skipped}`);
    await loadStickers();
  } catch (error) {
    toast(`Could not add: ${error.message}`, true);
  }
}

/* ---------- Detail dialog ---------- */

function openDetail(sticker) {
  state.detailSticker = sticker;

  $("#detail-image").src = fileUrl(sticker);
  $("#detail-image").alt = sticker.originalName;
  $("#detail-name").value = sticker.originalName;
  $("#detail-download").href = fileUrl(sticker);
  $("#detail-download").download = downloadName(sticker);
  detail.querySelector('[data-action="copy"]').textContent = sticker.animated ? "Copy GIF link" : "Copy";
  detail.querySelector('[data-action="copy-still"]').hidden = !sticker.animated;
  resetDeleteButton();

  const facts = [];
  if (sticker.width && sticker.height) {
    facts.push(`${sticker.width} × ${sticker.height}`);
  }
  facts.push(formatBytes(sticker.size));
  facts.push(`copied ${sticker.copyCount} time${sticker.copyCount === 1 ? "" : "s"}`);
  if (sticker.source) {
    facts.push(`from ${sticker.source}`);
  }
  $("#detail-meta").textContent = facts.join(", ");

  detail.showModal();
}

async function onDetailAction(event) {
  if (event.target === detail) {
    detail.close(); // A click on the backdrop.
    return;
  }

  const action = event.target.closest("[data-action]")?.dataset.action;
  const sticker = state.detailSticker;
  if (!action || !sticker) {
    return;
  }

  if (action === "copy") {
    await copySticker(sticker);
  } else if (action === "copy-still") {
    await copySticker(sticker, { still: true });
  } else if (action === "copy-link") {
    try {
      await navigator.clipboard.writeText(shareUrl(sticker));
      toast("Link copied");
    } catch (error) {
      toast(`Could not copy: ${error.message}`, true);
    }
  } else if (action === "similar") {
    await showSimilar(sticker);
  } else if (action === "delete") {
    await deleteDetailSticker(event.target.closest("button"));
  }
}

async function showSimilar(sticker) {
  try {
    const data = await api(`/api/stickers/${sticker.id}/similar`);
    if (!data.ready) {
      toast("This sticker has not been indexed yet. Try again in a moment.");
      return;
    }

    state.similar = { sticker, ids: data.results.map((result) => result.id) };
    state.query = "";
    searchInput.value = "";
    detail.close();
    setView("library");
    window.scrollTo({ top: 0 });
  } catch (error) {
    toast(`Could not find similar stickers: ${error.message}`, true);
  }
}

async function renameDetailSticker(event) {
  const sticker = state.detailSticker;
  const name = event.target.value.trim();

  if (!sticker || !name || name === sticker.originalName) {
    event.target.value = sticker?.originalName || "";
    return;
  }

  try {
    await api(`/api/stickers/${sticker.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name })
    });
    sticker.originalName = name;
    cards.delete(sticker.id); // Rebuild the card so its labels match.
    renderLibrary();
    toast("Renamed");
  } catch (error) {
    event.target.value = sticker.originalName;
    toast(`Could not rename: ${error.message}`, true);
  }
}

async function deleteDetailSticker(button) {
  const sticker = state.detailSticker;

  if (!button.classList.contains("is-armed")) {
    button.classList.add("is-armed");
    button.textContent = "Click again to delete";
    setTimeout(resetDeleteButton, 4000);
    return;
  }

  try {
    await api(`/api/stickers/${sticker.id}`, { method: "DELETE" });
    state.stickers = state.stickers.filter((other) => other.id !== sticker.id);
    state.byId.delete(sticker.id);
    cards.delete(sticker.id);
    detail.close();
    renderLibrary();
    toast("Deleted");
  } catch (error) {
    toast(`Could not delete: ${error.message}`, true);
  }
}

function resetDeleteButton() {
  const button = detail.querySelector('[data-action="delete"]');
  button.classList.remove("is-armed");
  button.textContent = "Delete";
}

/* ---------- Discover ---------- */

function setView(view) {
  state.view = view;
  history.replaceState(null, "", view === "discover" ? "#discover" : location.pathname);

  $("#view-library").hidden = view !== "library";
  $("#view-discover").hidden = view !== "discover";
  $("#library-filters").hidden = view !== "library";
  for (const tab of document.querySelectorAll(".tab")) {
    tab.setAttribute("aria-selected", String(tab.dataset.view === view));
  }

  searchInput.placeholder = view === "library" ? "Search by name or by what's in it" : "Search the web for stickers and GIFs";
  refreshForQuery();
}

async function renderDiscover() {
  const run = ++discoverRun;
  const query = state.query;
  const isCurrent = () => run === discoverRun && state.view === "discover";

  if (!discoverBody.hasChildNodes()) {
    discoverBody.replaceChildren(notice("Finding today's picks…"));
  }

  try {
    if (query) {
      const [stickers, gifs] = await Promise.all(["sticker", "gif"].map((kind) => discoverSearch(query, kind, 1)));
      if (!isCurrent()) {
        return;
      }

      const shelves = [
        searchShelf("Stickers", query, "sticker", stickers),
        searchShelf("GIFs", query, "gif", gifs)
      ].filter(Boolean);

      discoverBody.replaceChildren(...(shelves.length ? shelves : [notice(`Nothing on the web matches “${query}”`, "Try a simpler word or two.")]));
      renderProviders(stickers.providers);
      return;
    }

    const feed = await api("/api/discover");
    if (!isCurrent()) {
      return;
    }

    const shelves = feed.sections.map((section) => shelf(section.title, section.note, section.items));
    discoverBody.replaceChildren(...(shelves.length ? shelves : [notice("Nothing to show yet", "Discover could not reach any sticker source. It will try again shortly.")]));
    renderProviders(feed.providers);

    if (feed.pending) {
      setTimeout(() => isCurrent() && !state.query && renderDiscover(), FEED_POLL_MS);
    }
  } catch (error) {
    if (isCurrent()) {
      discoverBody.replaceChildren(notice("Discover is unavailable", error.message));
    }
  }
}

function discoverSearch(query, kind, page) {
  return api(`/api/discover/search?q=${encodeURIComponent(query)}&kind=${kind}&page=${page}`);
}

function shelf(title, note, items) {
  const section = document.createElement("section");
  section.className = "shelf";

  const heading = document.createElement("h2");
  heading.textContent = title;
  section.append(heading);

  if (note) {
    const noteEl = document.createElement("p");
    noteEl.className = "shelf-note";
    noteEl.textContent = note;
    section.append(noteEl);
  }

  const grid = document.createElement("div");
  grid.className = "grid";
  grid.append(...items.map(webCard));
  section.append(grid);
  return section;
}

function searchShelf(title, query, kind, firstPage) {
  if (firstPage.items.length === 0) {
    return null;
  }

  const section = shelf(title, null, firstPage.items);
  if (!firstPage.hasMore) {
    return section;
  }

  let page = 1;
  const more = document.createElement("button");
  more.type = "button";
  more.className = "button shelf-more";
  more.textContent = `Show more ${title.toLowerCase()}`;
  more.addEventListener("click", async () => {
    more.disabled = true;
    try {
      const next = await discoverSearch(query, kind, page + 1);
      page += 1;
      section.querySelector(".grid").append(...next.items.map(webCard));
      more.hidden = !next.hasMore;
    } catch (error) {
      toast(`Could not load more: ${error.message}`, true);
    } finally {
      more.disabled = false;
    }
  });
  section.append(more);
  return section;
}

function webCard(item) {
  const card = buildCard({
    title: item.title,
    still: item.still,
    preview: item.preview,
    animated: false, // Everything on the web shelves moves; a badge on every card says nothing.
    external: true
  });
  card.classList.add("card-web");
  card.querySelector(".card-main").title = item.title;

  const status = document.createElement("span");
  status.className = "card-status";
  card.append(status);

  const sync = () => {
    card.classList.toggle("is-owned", Boolean(item.stickerId));
    status.textContent = item.stickerId ? "In library" : "Add";
  };
  sync();

  card.querySelector(".card-main").addEventListener("click", async () => {
    const owned = state.byId.get(item.stickerId);
    if (owned) {
      await copySticker(owned);
      return;
    }

    if (card.classList.contains("is-busy")) {
      return;
    }

    card.classList.add("is-busy");
    status.textContent = "Adding…";
    try {
      const data = await api("/api/discover/add", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: item.provider, id: item.id, title: item.title, original: item.original })
      });

      if (!state.byId.has(data.sticker.id)) {
        state.stickers.push(data.sticker);
        state.byId.set(data.sticker.id, data.sticker);
        $("#library-count").textContent = state.stickers.length;
      }
      item.stickerId = data.sticker.id;
      toast("Added to your library. Click it again to copy.");
    } catch (error) {
      toast(`Could not add: ${error.message}`, true);
    } finally {
      card.classList.remove("is-busy");
      sync();
    }
  });

  return card;
}

function renderProviders(providers = []) {
  const media = providers.filter((provider) => provider.enabled && provider.id !== "noto");
  const lines = media.map((provider) => `Powered by ${provider.label}.`);
  lines.push("Animated emoji by Google Noto, CC BY 4.0.");

  if (media.length === 0) {
    lines.unshift("Trending stickers, GIFs, and web search need a free GIPHY or KLIPY key: set GIPHY_API_KEY or KLIPY_API_KEY for the service and restart it.");
  } else if (state.view === "discover") {
    searchInput.placeholder = `Search ${media.map((provider) => provider.label).join(" and ")}`;
  }

  attribution.hidden = false;
  attribution.textContent = lines.join(" ");
}

/* ---------- Helpers ---------- */

function notice(title, text) {
  const box = document.createElement("div");
  box.className = "notice";

  const heading = document.createElement("h2");
  heading.textContent = title;
  box.append(heading);

  if (text) {
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    box.append(paragraph);
  }

  return box;
}

async function api(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || `The server answered ${response.status}.`);
  }

  return data;
}

function toast(message, isError = false, sticky = false) {
  clearTimeout(toastTimer);
  toastEl.textContent = message;
  toastEl.classList.toggle("is-error", isError);
  toastEl.hidden = false;

  if (!sticky) {
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, isError ? 6000 : 2600);
  }
}

function downloadName(sticker) {
  const extension = sticker.filename.slice(sticker.filename.lastIndexOf("."));
  return sticker.originalName.toLowerCase().endsWith(extension) ? sticker.originalName : `${sticker.originalName}${extension}`;
}

function formatBytes(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function escapeAttribute(value) {
  return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function registerImageCache() {
  if (!("serviceWorker" in navigator)) {
    return;
  }

  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
