// TinyASR, Telegram's small speech-to-text models, on one CPU thread: half a second to load, about 250 MB
// of memory, and faster than real time on any recent laptop. One ~35 MB pack per group of languages.
// The engine is vendor/tinyasr.wasm; its C API is include/tinyasr.h and tinylid.h in github.com/dkaraush/tinyasr.
const RATE = 16000;
const HOST = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/";

// The languages of each pack, which are also its file name. The first pack with a language is used for it:
// English is in several, and this one lost the least under music.
const PACKS = ["en-es-it-pt", "hi-mr-ur", "ar", "fr-de", "id-ms", "tr-az", "ru-uk", "fa", "bn", "gu-pa-si-or-as",
  "ta-te-kn-ml", "zh", "yue", "ja", "ko", "vi", "th-lo", "km", "my", "nl-sv-no-da-is-af", "pl-cs-sk", "ro-sq",
  "hu-fi-et", "lt-lv", "bg-sr-hr-bs-sl-mk", "el", "he", "be", "ka-hy", "kk-ky", "uz", "tg", "tk", "tt-ba", "mn", "am",
  "ku"];
const FILES = { "ru-uk": "en-ru-uk", "gu-pa-si-or-as": "gu-bn-pa-si-or-as", km: "en-km" }; // named after more than that
export const packOf = lang => PACKS.find(p => p.split("-").includes(lang.split("-")[0]));
const CANDIDATES = PACKS.flatMap(p => p === "ku" ? ["ku-Sorani", "ku-Kurmanji"] : p.split("-")).join(",");

// A gunzipped model file, kept in the Cache API. onProgress(loaded, total) only while it downloads.
async function file(name, onProgress) {
  const url = `${HOST}${name}.gz`, cache = await caches.open("tinyasr");
  let r = await cache.match(url);
  if (!r) {
    const got = await fetch(url);
    if (!got.ok) throw new Error(`the speech model's server answered ${got.status}`);
    const total = +got.headers.get("content-length"), parts = [];
    let loaded = 0;
    for await (const part of got.body) { parts.push(part); onProgress(loaded += part.length, total); }
    r = new Response(new Blob(parts));
    await cache.put(url, r.clone());
  }
  return new Uint8Array(await new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

// Stretches of 5 s or more with sound but no words: [from, to] in seconds. It sometimes skips a passage.
export function gaps(words, audio) {
  const found = [], length = audio.length / RATE;
  let at = 0;
  for (const { start, end } of [...words, { start: length, end: length }]) {
    if (start - at >= 5) {
      const part = audio.subarray(Math.round(at * RATE), Math.round(start * RATE));
      if (part.reduce((s, x) => s + x * x, 0) / part.length > 1e-5) found.push([at, start]); // -50 dB
    }
    at = Math.max(at, end);
  }
  return found;
}

export async function loadTiny(onProgress = () => {}) {
  const [{ instance: { exports: x } }, lidFile, vadFile] = await Promise.all([
    WebAssembly.instantiateStreaming(fetch(chrome.runtime.getURL("vendor/tinyasr.wasm")), { env: { now: () => performance.now() / 1000 } }),
    file("tinylid.bin", () => {}), file("silero_vad.onnx", () => {})]);
  // Its memory can move whenever it grows, so a fresh view each time.
  const put = bytes => { const p = x.tinyasr_alloc(bytes.byteLength); new Uint8Array(x.memory.buffer).set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), p); return p; };
  const using = (bytes, fn) => { const p = put(bytes); try { return fn(p, bytes.byteLength); } finally { x.tinyasr_dealloc(p, bytes.byteLength); } };
  const text = s => new TextEncoder().encode(s + "\0");
  const read = p => { const m = new Uint8Array(x.memory.buffer); return new TextDecoder().decode(m.slice(p, m.indexOf(0, p))); };
  const err = x.tinyasr_alloc(512), code = x.tinyasr_alloc(32);
  const made = p => { if (!p) throw new Error(read(err)); return p; };

  const lid = using(lidFile, (p, n) => x.tinylid_load(p, n));
  using(vadFile, (p, n) => x.tinylid_set_vad(lid, p, n));

  // The language spoken, or null if nobody speaks. It listens to speech only, not to music.
  // All of it, as the talking may start late; it uses the first 30 s of speech.
  const detect = audio => using(audio, p => using(text(CANDIDATES), c =>
    x.tinylid_detect(lid, p, audio.length, c, code, 32, 0) === 1 ? read(code) : null));

  const models = {};
  const model = pack => models[pack] ??= file(`${FILES[pack] ?? pack}.tzf`, onProgress).then(bytes =>
    using(bytes, (p, n) => using(vadFile, (v, m) => made(x.tinyasr_load(p, n, v, m, err, 512)))))
    .catch(e => { delete models[pack]; throw e; });

  // Words with times. beam 1: with a wider search it threw whole passages away (its issues 91 and 160).
  async function listen(m, lang, audio, beam, onWords, cancelled) {
    const f = made(using(text(lang), l => x.tinyasr_file_new(m, l, beam, err, 512))), words = [];
    try {
      for (let i = 0; i <= audio.length; i += 5 * RATE) {
        if (i + 5 * RATE > audio.length) { using(audio.subarray(i), (p, n) => x.tinyasr_file_push(f, p, n / 4)); x.tinyasr_file_finish(f); }
        else using(audio.subarray(i, i + 5 * RATE), (p, n) => x.tinyasr_file_push(f, p, n / 4));
        for (let r; r = x.tinyasr_file_next(f);) words.push(...JSON.parse(read(r)));
        onWords(words, i / audio.length);
        await scheduler.postTask(() => {}, { priority: "background" }); // it blocks this page, so let messages in
        if (cancelled()) throw new Error("cancelled");
      }
    } finally { x.tinyasr_file_free(f); }
    return words;
  }

  // -> { text, language }. partial(text so far, fraction)
  async function transcribe(audio, partial = () => {}, cancelled = () => false) {
    const lang = detect(audio);
    if (!lang) return { text: "" };
    const m = await model(packOf(lang));
    // Languages written without spaces mark the words to join.
    const join = words => words.map(w => (w.join ? "" : " ") + w.text).join("").trim();
    const words = await listen(m, lang, audio, 1, (w, done) => partial(join(w), done), cancelled);
    for (const [from, to] of gaps(words, audio)) {
      const more = await listen(m, lang, audio.subarray(Math.round(from * RATE), Math.round(to * RATE)), 4, () => {}, cancelled);
      words.push(...more.map(w => ({ ...w, start: w.start + from, end: w.end + from })));
    }
    words.sort((a, b) => a.start - b.start);
    return { text: join(words), language: lang.split("-")[0] };
  }
  return { transcribe };
}
