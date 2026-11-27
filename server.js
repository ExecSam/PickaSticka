const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const stream = require("node:stream/promises");

const Database = require("better-sqlite3");
const express = require("express");
const multer = require("multer");
const sharp = require("sharp");
const unzipper = require("unzipper");

const { createDiscover } = require("./lib/discover");
const { createSmartSearch, dot, vectorToBlob, blobToVector, MODEL_ID } = require("./lib/smart");

const PORT = Number(process.env.PORT || 6767);
const ROOT = __dirname;
const DATA_DIR = process.env.PICKASTICKA_DATA_DIR || path.join(ROOT, "data");
const STICKER_DIR = process.env.PICKASTICKA_STICKER_DIR || path.join(DATA_DIR, "stickers");
const THUMB_DIR = process.env.PICKASTICKA_THUMB_DIR || path.join(DATA_DIR, "thumbs");
const MODEL_DIR = process.env.PICKASTICKA_MODEL_DIR || path.join(DATA_DIR, "models");
const TMP_DIR = path.join(DATA_DIR, "tmp");
const DB_PATH = process.env.PICKASTICKA_DB_PATH || path.join(DATA_DIR, "pickasticka.sqlite");

const MAX_FILE_SIZE = Number(process.env.PICKASTICKA_MAX_FILE_SIZE || 50 * 1024 * 1024);
const MAX_ZIP_SIZE = Number(process.env.PICKASTICKA_MAX_ZIP_SIZE || 500 * 1024 * 1024);
const THUMBNAIL_SIZE = Number(process.env.PICKASTICKA_THUMBNAIL_SIZE || 320);
const PREVIEW_SIZE = 240;
const PREVIEW_WORTHWHILE_RATIO = 0.7;
const SMART_SEARCH = (process.env.PICKASTICKA_SMART_SEARCH || "on").toLowerCase() !== "off";
const STATIC_IMAGE_MAX_AGE = "30d";
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
const ZIP_EXTENSION = ".zip";
const FORMATS = {
  jpeg: { extension: ".jpg", mimeType: "image/jpeg" },
  png: { extension: ".png", mimeType: "image/png" },
  gif: { extension: ".gif", mimeType: "image/gif" },
  webp: { extension: ".webp", mimeType: "image/webp" }
};
const SMART_RESULT_LIMIT = 60;
const SIMILAR_LIMIT = 24;
const DISCOVER_REFRESH_MS = 30 * 60 * 1000;

const upload = multer({
  dest: TMP_DIR,
  limits: {
    fileSize: MAX_ZIP_SIZE
  }
});

// libvips keeps recently read files open, which blocks deleting them on Windows.
sharp.cache({ files: 0 });

const app = express();

fs.mkdirSync(STICKER_DIR, { recursive: true });
fs.mkdirSync(THUMB_DIR, { recursive: true });
fs.mkdirSync(MODEL_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS stickers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL UNIQUE,
    thumbnail_filename TEXT,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    copy_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_stickers_usage
  ON stickers(copy_count DESC, updated_at DESC);

  CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);
ensureColumn("stickers", "thumbnail_filename", "TEXT");
ensureColumn("stickers", "preview_filename", "TEXT");
ensureColumn("stickers", "width", "INTEGER");
ensureColumn("stickers", "height", "INTEGER");
ensureColumn("stickers", "animated", "INTEGER NOT NULL DEFAULT 0");
ensureColumn("stickers", "source", "TEXT");
ensureColumn("stickers", "source_id", "TEXT");
ensureColumn("stickers", "source_url", "TEXT");
ensureColumn("stickers", "embedding", "BLOB");
db.exec("CREATE INDEX IF NOT EXISTS idx_stickers_source ON stickers(source, source_id)");

const STICKER_COLUMNS = `
  id, filename, thumbnail_filename AS thumbnailFilename, preview_filename AS previewFilename,
  original_name AS originalName, mime_type AS mimeType, size, width, height, animated,
  source, source_id AS sourceId, source_url AS sourceUrl,
  copy_count AS copyCount, created_at AS createdAt, updated_at AS updatedAt
`;

const insertSticker = db.prepare(`
  INSERT INTO stickers (filename, thumbnail_filename, preview_filename, original_name, mime_type,
    size, width, height, animated, source, source_id, source_url)
  VALUES (@filename, @thumbnailFilename, @previewFilename, @originalName, @mimeType,
    @size, @width, @height, @animated, @source, @sourceId, @sourceUrl)
`);
const listStickers = db.prepare(`
  SELECT ${STICKER_COLUMNS}
  FROM stickers
  ORDER BY copy_count DESC, updated_at DESC, id DESC
`);
const getSticker = db.prepare(`SELECT ${STICKER_COLUMNS} FROM stickers WHERE id = ?`);
const getStickerBySource = db.prepare("SELECT id FROM stickers WHERE source = ? AND source_id = ?");
const listStickerFiles = db.prepare(`
  SELECT id, filename, thumbnail_filename AS thumbnailFilename,
    preview_filename AS previewFilename, width
  FROM stickers
  ORDER BY id ASC
`);
const setStickerMedia = db.prepare(`
  UPDATE stickers
  SET thumbnail_filename = @thumbnailFilename, preview_filename = @previewFilename,
    width = @width, height = @height, animated = @animated
  WHERE id = @id
`);
const incrementCopy = db.prepare(`
  UPDATE stickers
  SET copy_count = copy_count + 1, updated_at = CURRENT_TIMESTAMP
  WHERE id = ?
`);
const renameSticker = db.prepare("UPDATE stickers SET original_name = ? WHERE id = ?");
const deleteSticker = db.prepare("DELETE FROM stickers WHERE id = ?");
const listEmbeddings = db.prepare("SELECT id, embedding FROM stickers WHERE embedding IS NOT NULL");
const listUnembedded = db.prepare("SELECT id, filename FROM stickers WHERE embedding IS NULL ORDER BY copy_count DESC, id DESC");
const setEmbedding = db.prepare("UPDATE stickers SET embedding = ? WHERE id = ?");
const getKv = db.prepare("SELECT value FROM kv WHERE key = ?");
const setKv = db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");

const store = {
  get(key) {
    const row = getKv.get(key);
    return row ? JSON.parse(row.value) : null;
  },
  set(key, value) {
    setKv.run(key, JSON.stringify(value));
  }
};

// Embeddings from a different model live in a different vector space; start over if it changed.
if (store.get("embedding-model") !== MODEL_ID) {
  db.exec("UPDATE stickers SET embedding = NULL");
  store.set("embedding-model", MODEL_ID);
}

const vectors = new Map();
for (const row of listEmbeddings.all()) {
  vectors.set(row.id, blobToVector(row.embedding));
}

const smart = createSmartSearch({ cacheDir: MODEL_DIR, enabled: SMART_SEARCH });
const discover = createDiscover({
  smart,
  store,
  getLibraryVectors: () => [...vectors.values()],
  hasSource: (source, sourceId) => getStickerBySource.get(source, sourceId)?.id || null
});

const unembeddable = new Set();
let embedding = null;

app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
app.use(express.static(path.join(ROOT, "public"), {
  setHeaders(res, filePath) {
    // The app shell is tiny; always revalidate so a deploy never serves mismatched HTML and JS.
    const isFont = path.extname(filePath) === ".woff2";
    res.setHeader("Cache-Control", isFont ? "public, max-age=2592000, immutable" : "public, max-age=0, must-revalidate");
  }
}));
app.use("/stickers", express.static(STICKER_DIR, {
  immutable: true,
  maxAge: STATIC_IMAGE_MAX_AGE
}));
app.use("/thumbs", express.static(THUMB_DIR, {
  immutable: true,
  maxAge: STATIC_IMAGE_MAX_AGE
}));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, port: PORT, smartSearch: smart.state, indexed: vectors.size });
});

app.get("/api/stickers", (_req, res) => {
  res.json({ stickers: listStickers.all() });
});

app.get("/api/search", async (req, res, next) => {
  try {
    const query = String(req.query.q || "").trim().slice(0, 200);

    if (!smart.enabled || !query) {
      res.json({ ready: smart.enabled, results: [] });
      return;
    }

    if (smart.state !== "ready") {
      scheduleEmbedding();
      res.json({ ready: false, results: [] });
      return;
    }

    const results = rankByVector(await smart.embedText(query));
    res.json({ ready: true, indexed: vectors.size, results });
  } catch (error) {
    next(error);
  }
});

app.get("/api/stickers/:id/similar", (req, res) => {
  const id = Number(req.params.id);
  const vector = vectors.get(id);

  if (!vector) {
    res.json({ ready: false, results: [] });
    return;
  }

  const results = [...vectors]
    .filter(([otherId]) => otherId !== id)
    .map(([otherId, other]) => ({ id: otherId, score: dot(vector, other) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, SIMILAR_LIMIT);

  res.json({ ready: true, results });
});

app.post("/api/stickers/:id/copy", (req, res) => {
  const sticker = findSticker(req.params.id);

  if (!sticker) {
    res.status(404).json({ error: "Sticker not found." });
    return;
  }

  incrementCopy.run(sticker.id);
  res.json({ copyCount: sticker.copyCount + 1 });
});

app.patch("/api/stickers/:id", (req, res) => {
  const sticker = findSticker(req.params.id);
  const name = String(req.body?.name || "").replace(/\s+/g, " ").trim().slice(0, 180);

  if (!sticker) {
    res.status(404).json({ error: "Sticker not found." });
    return;
  }

  if (!name) {
    res.status(400).json({ error: "A sticker needs a name." });
    return;
  }

  renameSticker.run(name, sticker.id);
  res.json({ sticker: getSticker.get(sticker.id) });
});

app.delete("/api/stickers/:id", async (req, res, next) => {
  try {
    const sticker = findSticker(req.params.id);

    if (!sticker) {
      res.status(404).json({ error: "Sticker not found." });
      return;
    }

    // Files first: if one cannot be removed the sticker stays listed rather than orphaning its file.
    await Promise.all([
      removeFile(path.join(STICKER_DIR, sticker.filename)),
      sticker.thumbnailFilename && removeFile(path.join(THUMB_DIR, sticker.thumbnailFilename)),
      sticker.previewFilename && removeFile(path.join(THUMB_DIR, sticker.previewFilename))
    ]);
    deleteSticker.run(sticker.id);
    vectors.delete(sticker.id);

    res.json({ deleted: sticker.id });
  } catch (error) {
    next(error);
  }
});

app.post("/api/upload", upload.array("stickers", 25), async (req, res, next) => {
  try {
    const files = req.files || [];
    if (files.length === 0) {
      res.status(400).json({ error: "No files were uploaded." });
      return;
    }

    const imported = [];
    const skipped = [];

    for (const file of files) {
      const extension = path.extname(file.originalname).toLowerCase();

      if (extension === ZIP_EXTENSION) {
        const zipResults = await importZip(file.path);
        imported.push(...zipResults.imported);
        skipped.push(...zipResults.skipped);
        await removeFile(file.path);
        continue;
      }

      if (!IMAGE_EXTENSIONS.has(extension)) {
        skipped.push({ name: file.originalname, reason: "Unsupported file type." });
        await removeFile(file.path);
        continue;
      }

      if (file.size > MAX_FILE_SIZE) {
        skipped.push({ name: file.originalname, reason: "File is too large." });
        await removeFile(file.path);
        continue;
      }

      const sticker = await persistStickerFile(file.path, file.originalname);
      if (sticker) {
        imported.push(sticker);
      } else {
        skipped.push({ name: file.originalname, reason: "Not a readable image." });
      }
    }

    scheduleEmbedding();
    res.status(201).json({ imported, skipped });
  } catch (error) {
    next(error);
  }
});

app.get("/api/discover", async (_req, res, next) => {
  try {
    res.json(await discover.getFeed());
  } catch (error) {
    next(error);
  }
});

app.get("/api/discover/search", async (req, res, next) => {
  try {
    const query = String(req.query.q || "").trim().slice(0, 100);
    const kind = req.query.kind === "gif" ? "gif" : "sticker";
    const page = Math.min(Math.max(Number.parseInt(req.query.page, 10) || 1, 1), 50);

    if (!query) {
      res.json({ items: [], hasMore: false, providers: discover.status() });
      return;
    }

    res.json(await discover.search(query, kind, page));
  } catch (error) {
    next(error);
  }
});

app.post("/api/discover/add", async (req, res, next) => {
  try {
    const provider = String(req.body?.provider || "");
    const sourceId = String(req.body?.id || "").slice(0, 120);
    const url = String(req.body?.original || "");
    const title = String(req.body?.title || "").replace(/\s+/g, " ").trim().slice(0, 120) || "sticker";

    if (!sourceId || !discover.isAllowedDownload(provider, url)) {
      res.status(400).json({ error: "That item cannot be added." });
      return;
    }

    const existing = getStickerBySource.get(provider, sourceId);
    if (existing) {
      res.json({ sticker: getSticker.get(existing.id), existing: true });
      return;
    }

    const tmpPath = await downloadToTmp(url, (finalUrl) => discover.isAllowedDownload(provider, finalUrl));
    const sticker = tmpPath && await persistStickerFile(tmpPath, title, { source: provider, sourceId, sourceUrl: url });

    if (!sticker) {
      res.status(502).json({ error: "That item could not be downloaded." });
      return;
    }

    scheduleEmbedding();
    res.status(201).json({ sticker });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: "Something went wrong while handling that request." });
});

start().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

async function importZip(zipPath) {
  const imported = [];
  const skipped = [];
  const directory = await unzipper.Open.file(zipPath);

  for (const entry of directory.files) {
    if (entry.type !== "File") {
      continue;
    }

    const originalName = path.basename(entry.path);
    const extension = path.extname(originalName).toLowerCase();

    if (!IMAGE_EXTENSIONS.has(extension)) {
      skipped.push({ name: entry.path, reason: "Unsupported file type." });
      continue;
    }

    if (entry.uncompressedSize > MAX_FILE_SIZE) {
      skipped.push({ name: entry.path, reason: "File is too large." });
      continue;
    }

    const tmpPath = path.join(TMP_DIR, `${crypto.randomUUID()}${extension}`);
    await stream.pipeline(entry.stream(), fs.createWriteStream(tmpPath, { flags: "wx" }));

    const sticker = await persistStickerFile(tmpPath, originalName);
    if (sticker) {
      imported.push(sticker);
    } else {
      skipped.push({ name: entry.path, reason: "Not a readable image." });
    }
  }

  return { imported, skipped };
}

async function downloadToTmp(url, isAllowed) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });

  if (!response.ok || !isAllowed(response.url) || Number(response.headers.get("content-length")) > MAX_FILE_SIZE) {
    return null;
  }

  const body = Buffer.from(await response.arrayBuffer());
  if (body.length === 0 || body.length > MAX_FILE_SIZE) {
    return null;
  }

  const tmpPath = path.join(TMP_DIR, crypto.randomUUID());
  await fsp.writeFile(tmpPath, body, { flag: "wx" });
  return tmpPath;
}

// Moves an image into the library. The stored type comes from the file's contents, not its name.
// Resolves to null (and removes the file) when it is not an image we can serve.
async function persistStickerFile(sourcePath, originalName, origin = {}) {
  let media;
  try {
    media = await probeImage(sourcePath);
  } catch {
    media = null;
  }

  const format = media && FORMATS[media.format];
  if (!format) {
    await removeFile(sourcePath);
    return null;
  }

  const filename = `${Date.now()}-${crypto.randomUUID()}${format.extension}`;
  const destination = path.join(STICKER_DIR, filename);
  const { size } = await fsp.stat(sourcePath);

  await fsp.rename(sourcePath, destination);
  const generated = await generateDerivatives(destination, filename, media.animated);

  const result = insertSticker.run({
    filename,
    thumbnailFilename: generated.thumbnailFilename,
    previewFilename: generated.previewFilename,
    originalName: cleanOriginalName(originalName),
    mimeType: format.mimeType,
    size,
    width: media.width,
    height: media.height,
    animated: media.animated ? 1 : 0,
    source: origin.source || null,
    sourceId: origin.sourceId || null,
    sourceUrl: origin.sourceUrl || null
  });

  return getSticker.get(result.lastInsertRowid);
}

async function probeImage(filePath) {
  const metadata = await sharp(filePath, { animated: true }).metadata();
  return {
    format: metadata.format,
    width: metadata.width || null,
    height: metadata.pageHeight || metadata.height || null,
    animated: (metadata.pages || 1) > 1
  };
}

// Every sticker gets a still thumbnail; animated ones also get a small looping preview for hover.
// When the preview would not be meaningfully smaller than the original, the original plays instead.
async function generateDerivatives(sourcePath, filename, animated) {
  const base = path.parse(filename).name;
  const thumbnailFilename = `${base}-thumb.webp`;
  let previewFilename = null;

  await writeWebp(sourcePath, path.join(THUMB_DIR, thumbnailFilename), { animated: false });

  if (animated) {
    const previewPath = path.join(THUMB_DIR, `${base}-preview.webp`);
    await writeWebp(sourcePath, previewPath, { animated: true });

    const [preview, original] = await Promise.all([fsp.stat(previewPath), fsp.stat(sourcePath)]);
    if (preview.size < original.size * PREVIEW_WORTHWHILE_RATIO) {
      previewFilename = path.basename(previewPath);
    } else {
      await removeFile(previewPath);
    }
  }

  return { thumbnailFilename, previewFilename };
}

async function writeWebp(sourcePath, destinationPath, { animated }) {
  const tempPath = `${destinationPath}.${crypto.randomUUID()}.tmp`;

  try {
    await sharp(sourcePath, animated ? { animated: true } : { pages: 1 })
      .rotate()
      .resize({
        width: animated ? PREVIEW_SIZE : THUMBNAIL_SIZE,
        height: animated ? PREVIEW_SIZE : THUMBNAIL_SIZE,
        fit: "inside",
        withoutEnlargement: true
      })
      .webp({
        quality: animated ? 50 : 72,
        effort: 4
      })
      .toFile(tempPath);

    await fsp.rename(tempPath, destinationPath);
  } catch (error) {
    await fsp.rm(tempPath, { force: true });
    throw error;
  }
}

function rankByVector(queryVector) {
  const scored = [];
  let sum = 0;
  let sumOfSquares = 0;

  for (const [id, vector] of vectors) {
    const score = dot(queryVector, vector);
    scored.push({ id, score });
    sum += score;
    sumOfSquares += score * score;
  }

  if (scored.length === 0) {
    return [];
  }

  // CLIP scores sit in a narrow band that shifts per query, so keep what stands out from the pack
  // rather than applying a fixed cut-off.
  const mean = sum / scored.length;
  const deviation = Math.sqrt(Math.max(sumOfSquares / scored.length - mean * mean, 0));
  const threshold = mean + deviation * 1.25;

  return scored
    .filter((entry) => entry.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, SMART_RESULT_LIMIT);
}

function scheduleEmbedding() {
  if (!smart.enabled || embedding) {
    return;
  }

  embedding = embedMissing()
    .catch((error) => console.error("Smart search indexing stopped:", error.message))
    .finally(() => {
      embedding = null;
    });
}

async function embedMissing() {
  await smart.load();

  for (;;) {
    const pending = listUnembedded.all().filter((row) => !unembeddable.has(row.id));
    if (pending.length === 0) {
      return;
    }

    for (const row of pending) {
      try {
        const vector = await smart.embedImage(path.join(STICKER_DIR, row.filename));
        setEmbedding.run(vectorToBlob(vector), row.id);
        vectors.set(row.id, vector);
      } catch (error) {
        unembeddable.add(row.id);
        console.error(`Could not index ${row.filename}:`, error.message);
      }
    }
  }
}

function findSticker(rawId) {
  const id = Number(rawId);
  return Number.isInteger(id) ? getSticker.get(id) : null;
}

async function removeFile(filePath) {
  await fsp.rm(filePath, { force: true });
}

function cleanOriginalName(name) {
  return path.basename(name).replace(/[^\w.\- ()[\],!?'&+]/g, "_").slice(0, 180) || "sticker";
}

async function start() {
  await backfillDerivatives();

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`PickaSticka is running on http://0.0.0.0:${PORT}`);
  });

  scheduleEmbedding();
  setInterval(() => {
    discover.getFeed().catch((error) => console.error("Discover refresh failed:", error.message));
  }, DISCOVER_REFRESH_MS).unref();
}

// Fills in thumbnails, previews, and dimensions for stickers stored before those existed.
async function backfillDerivatives() {
  for (const sticker of listStickerFiles.all()) {
    const sourcePath = path.join(STICKER_DIR, sticker.filename);
    const hasThumbnail = sticker.thumbnailFilename && await fileExists(path.join(THUMB_DIR, sticker.thumbnailFilename));

    if (hasThumbnail && sticker.width) {
      continue;
    }

    try {
      if (!(await fileExists(sourcePath))) {
        continue;
      }

      const media = await probeImage(sourcePath);
      // A still image that already has its thumbnail only needs its dimensions recorded.
      const generated = hasThumbnail && !media.animated
        ? { thumbnailFilename: sticker.thumbnailFilename, previewFilename: null }
        : await generateDerivatives(sourcePath, sticker.filename, media.animated);
      setStickerMedia.run({
        id: sticker.id,
        thumbnailFilename: generated.thumbnailFilename,
        previewFilename: generated.previewFilename,
        width: media.width,
        height: media.height,
        animated: media.animated ? 1 : 0
      });
    } catch (error) {
      console.error(`Could not prepare ${sticker.filename}:`, error.message);
    }
  }
}

async function fileExists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function ensureColumn(tableName, columnName, columnType) {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (columns.some((column) => column.name === columnName)) {
    return;
  }

  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnType}`);
}
