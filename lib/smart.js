// Local CLIP embeddings: lets stickers be searched by what they look like,
// and lets Discover rank web results by how well they fit the library.

const sharp = require("sharp");

const MODEL_ID = process.env.PICKASTICKA_CLIP_MODEL || "Xenova/clip-vit-base-patch32";
const DTYPE = process.env.PICKASTICKA_CLIP_DTYPE || "q8";
const INPUT_SIZE = 224;
const WHITE = { r: 255, g: 255, b: 255 };

function createSmartSearch({ cacheDir, enabled = true }) {
  let modelPromise = null;
  let queue = Promise.resolve();
  let state = enabled ? "idle" : "off";

  function load() {
    if (!enabled) {
      return Promise.reject(new Error("Smart search is disabled."));
    }

    if (!modelPromise) {
      state = "loading";
      modelPromise = loadModel(cacheDir).then(
        (model) => {
          state = "ready";
          return model;
        },
        (error) => {
          state = "error";
          modelPromise = null;
          throw error;
        }
      );
    }

    return modelPromise;
  }

  // Inference is serialised so a burst of uploads cannot starve the event loop's host of CPU.
  function enqueue(task) {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  }

  async function embedImage(input) {
    const model = await load();
    const { data } = await sharp(input, { pages: 1 })
      .rotate()
      .flatten({ background: WHITE })
      .resize(INPUT_SIZE, INPUT_SIZE, { fit: "contain", background: WHITE })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    return enqueue(async () => {
      const image = new model.RawImage(new Uint8ClampedArray(data), INPUT_SIZE, INPUT_SIZE, 3);
      const { image_embeds: embeds } = await model.vision(await model.processor(image));
      return normalize(embeds.data);
    });
  }

  async function embedText(text) {
    const model = await load();

    return enqueue(async () => {
      const inputs = model.tokenizer([text], { padding: true, truncation: true });
      const { text_embeds: embeds } = await model.text(inputs);
      return normalize(embeds.data);
    });
  }

  return {
    embedImage,
    embedText,
    load,
    get enabled() {
      return enabled;
    },
    get state() {
      return state;
    }
  };
}

async function loadModel(cacheDir) {
  const transformers = await import("@huggingface/transformers");
  transformers.env.cacheDir = cacheDir;

  const [tokenizer, processor, text, vision] = await Promise.all([
    transformers.AutoTokenizer.from_pretrained(MODEL_ID),
    transformers.AutoProcessor.from_pretrained(MODEL_ID),
    transformers.CLIPTextModelWithProjection.from_pretrained(MODEL_ID, { dtype: DTYPE }),
    transformers.CLIPVisionModelWithProjection.from_pretrained(MODEL_ID, { dtype: DTYPE })
  ]);

  return { tokenizer, processor, text, vision, RawImage: transformers.RawImage };
}

function normalize(values) {
  let sum = 0;
  for (const value of values) {
    sum += value * value;
  }

  const length = Math.sqrt(sum) || 1;
  return Float32Array.from(values, (value) => value / length);
}

function dot(a, b) {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) {
    sum += a[index] * b[index];
  }
  return sum;
}

function vectorToBlob(vector) {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

function blobToVector(blob) {
  return new Float32Array(new Uint8Array(blob).buffer);
}

module.exports = { createSmartSearch, dot, vectorToBlob, blobToVector, MODEL_ID };
