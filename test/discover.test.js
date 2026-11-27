const assert = require("node:assert/strict");
const test = require("node:test");

const { normalizeGiphy, normalizeKlipy, normalizeNoto } = require("../lib/discover");

// Shapes follow the providers' published API documentation.

test("GIPHY results map to a still, a small preview, and the original", () => {
  const item = normalizeGiphy({
    id: "abc123",
    title: "Happy Dance Sticker by Someone",
    images: {
      original: { url: "https://media2.giphy.com/media/abc123/giphy.gif", width: "480", height: "480" },
      fixed_width: { url: "https://media2.giphy.com/media/abc123/200w.gif", webp: "https://media2.giphy.com/media/abc123/200w.webp", width: "200", height: "200" },
      fixed_width_still: { url: "https://media2.giphy.com/media/abc123/200w_s.gif" }
    }
  }, "sticker");

  assert.deepEqual(item, {
    provider: "giphy",
    id: "abc123",
    kind: "sticker",
    title: "Happy Dance",
    still: "https://media2.giphy.com/media/abc123/200w_s.gif",
    preview: "https://media2.giphy.com/media/abc123/200w.webp",
    original: "https://media2.giphy.com/media/abc123/giphy.gif",
    width: 200,
    height: 200
  });
  assert.equal(normalizeGiphy({ id: "no-media" }, "gif"), null);
});

test("KLIPY results map to a still, a small preview, and the original", () => {
  const prefix = "https://static.klipy.com/ii/ffd4/e8/3a";
  const item = normalizeKlipy({
    id: 6914457558367152,
    slug: "grrr-rawr-sticker",
    title: "Grrr Rawr Sticker",
    type: "sticker",
    file: {
      hd: { gif: { url: `${prefix}/hd.gif`, width: 189, height: 200 }, png: { url: `${prefix}/hd.png` } },
      sm: { gif: { url: `${prefix}/sm.gif`, width: 85, height: 90 }, webp: { url: `${prefix}/sm.webp`, width: 85, height: 90 }, png: { url: `${prefix}/sm.png` } }
    }
  }, "sticker");

  assert.deepEqual(item, {
    provider: "klipy",
    id: "6914457558367152",
    kind: "sticker",
    title: "Grrr Rawr",
    still: `${prefix}/sm.png`,
    preview: `${prefix}/sm.webp`,
    original: `${prefix}/hd.gif`,
    width: 85,
    height: 90
  });
  assert.equal(normalizeKlipy({ id: 1, type: "ad", content: "<div></div>" }, "gif"), null, "entries without media are dropped");
});

test("animated emoji point at Google's hosted assets", () => {
  const item = normalizeNoto({ codepoint: "1f63a", tags: [":smiley-cat:", ":cat-smile:"] });
  assert.equal(item.title, "smiley cat, cat smile");
  assert.equal(item.original, "https://fonts.gstatic.com/s/e/notoemoji/latest/1f63a/512.gif");
});
