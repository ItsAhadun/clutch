// Transcribes Reels that have no Instagram captions, on this computer: with Whisper on the graphics card
// or TinyASR on the CPU.
// An offscreen document, not the service worker: it needs AudioContext to decode the video and WebGPU,
// and it keeps the model loaded between Reels. sw.js opens it, on CC or ahead of time when Instagram
// opens, with the model picked in the popup in its address; video.js talks to it over ports.
import { env, pipeline } from "./vendor/transformers.min.js";
import { RATE, MAX_TOKENS, guide, transcribeAll } from "./src/whisper.js";
import { loadTiny } from "./src/tiny.js";

const WHISPER = "onnx-community/whisper-large-v3-turbo";
// Set while the graphics card works. Still there at the start: the last try died (out of memory), so use
// TinyASR this time.
const DIED = "gpu-busy";

// "accurate": Whisper wherever it can run, which takes half-precision support. "light": TinyASR. "auto":
// Whisper only on cards known to be fast enough. Not Intel's: they take 20 s for a minute of audio and
// share the 3 GB with everything else. Nor AMD's: some turn 4-bit half precision into garbage
// (onnxruntime issue 34078).
async function useWhisper() {
  const choice = new URLSearchParams(location.search).get("model");
  const died = localStorage.getItem(DIED);
  localStorage.removeItem(DIED);
  if (died || choice === "light") return false;
  const gpu = await navigator.gpu?.requestAdapter().catch(() => null);
  if (!gpu?.features.has("shader-f16") || gpu.info.isFallbackAdapter) return false;
  return choice === "accurate" || ["nvidia", "apple"].includes(gpu.info.vendor);
}

let engine; // the promise of { name, transcribe(audio, partial(text, fraction), cancelled) }
let failed = false; // ONNX Runtime can't be used again after an error, so the page has to close
let gpuJobs = 0;
const watchers = new Set(); // status callbacks of the jobs waiting for a model
const mb = n => Math.round(n / 1e6);
const loading = (loaded, total) => watchers.forEach(w =>
  w(`Loading the speech model: ${mb(loaded)} of ${mb(total)} MB (downloaded only the first time)`, loaded / total));

const load = () => engine ??= (async () => {
  if (await useWhisper()) return loadWhisper();
  // low: sw.js found too little memory for the model that was picked.
  const low = new URLSearchParams(location.search).has("low");
  return { name: low ? "TinyASR, as memory is short for Whisper" : "TinyASR", ...await loadTiny(loading) };
})().catch(e => { failed = !!localStorage.getItem(DIED); throw e; });

async function loadWhisper() {
  // MV3 can't run code from the web, so ONNX Runtime ships in vendor/. Only the model weights are
  // downloaded, once, and then come from the Cache API.
  const file = ext => chrome.runtime.getURL(`vendor/ort-wasm-simd-threaded.asyncify.${ext}`);
  env.backends.onnx.wasm.wasmPaths = { mjs: file("mjs"), wasm: file("wasm") };
  env.useWasmCache = false; // that cache imports the runtime from a blob: URL, which extension CSP blocks
  const asr = await pipeline("automatic-speech-recognition", WHISPER, { device: "webgpu", dtype: "q4f16",
    // Fires for cache reads too, hence "loading". Only the first time is it a real download.
    progress_callback: i => {
      if (i.status !== "progress_total" || !i.total) return;
      if (i.loaded >= i.total) localStorage.setItem(DIED, 1); // not sooner: people quit during a download
      loading(i.loaded, i.total);
    } });
  // A graphics card compiles its programs on first use: do that now, on silence, not while someone waits.
  await decode(asr, new Float32Array(RATE), undefined, () => false);
  localStorage.removeItem(DIED);
  forgetBase();
  return { name: "Whisper", transcribe: (...job) => whisper(asr, ...job) };
}

// The model used up to 1.2.0: 80 MB nobody needs any more.
async function forgetBase() {
  const cache = await caches.open("transformers-cache");
  for (const r of await cache.keys()) if (r.url.includes("/whisper-base/")) cache.delete(r);
}

// One pass over up to 30 s. onToken gets the tokens so far; returning false stops the pass.
async function decode(asr, samples, lang, onToken) {
  const g = asr.model.generation_config;
  const { input_features } = await asr.processor(samples);
  const steer = guide(g, lang, onToken);
  const out = await asr.model.generate({ inputs: input_features, decoder_input_ids: [g.decoder_start_token_id],
    suppress_tokens: null, max_new_tokens: MAX_TOKENS, logits_processor: [steer.step] });
  const ids = out[0].tolist();
  return { ...steer, sentences: steer.sentences(ids), full: ids.length > MAX_TOKENS };
}

async function whisper(asr, audio, partial, cancelled) {
  const textOf = ids => asr.tokenizer.decode(ids, { skip_special_tokens: true });
  const eot = asr.model.generation_config.eos_token_id;
  const join = list => list.map(s => textOf(s.ids).trim()).filter(t => /[\p{L}\p{N}]/u.test(t)).join(" ");
  let done = "", fraction = 0;
  gpuJobs++;
  localStorage.setItem(DIED, 1);
  try {
    const { sentences, lang } = await transcribeAll(audio, async (samples, lang) => {
      const r = await decode(asr, samples, lang, seq => {
        if (cancelled()) return false;
        // Words as they come, a few at a time.
        if (seq.length % 6 === 5) partial(`${done} ${textOf(seq.filter(t => t < eot))}`.replace(/\s+/g, " ").trim(), fraction);
      });
      if (cancelled()) throw new Error("cancelled");
      return r;
    }, (found, f) => partial(done = join(found), fraction = f));
    return { text: join(sentences), language: lang && asr.tokenizer.decode([lang]).slice(2, -2) }; // "<|ur|>" -> "ur"
  } catch (e) {
    if (!cancelled()) failed = true;
    throw e;
  } finally {
    if (!--gpuJobs && !failed) localStorage.removeItem(DIED);
  }
}

// 16 kHz mono, as both models want it.
async function audioOf(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Instagram answered ${r.status} for the video file`);
  const file = await r.arrayBuffer();
  let a;
  try { a = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(file); }
  catch { throw new Error("the video has no sound"); }
  const [mono, ...rest] = Array.from({ length: a.numberOfChannels }, (_, i) => a.getChannelData(i));
  if (rest.length) for (let i = 0; i < mono.length; i++) mono[i] = rest.reduce((s, c) => s + c[i], mono[i]) / (rest.length + 1);
  return mono;
}

// status(text, fraction): fraction is 0–1, or undefined while there's nothing to measure.
// partial(text): the transcript so far.
export async function transcribe(url, status = () => {}, partial = () => {}, cancelled = () => false) {
  status("Getting the Reel's audio…");
  watchers.add(status);
  try {
    const [audio, { name, transcribe }] = await Promise.all([audioOf(url), load()]);
    const running = "Transcribing on this computer…";
    status(running, 0);
    const result = await transcribe(audio, (text, fraction) => { status(running, fraction); partial(text); }, cancelled);
    return { ...result, model: name };
  } finally { watchers.delete(status); }
}

// ---- Lifetime ----
// The model stays loaded while a visible Instagram tab holds a "warm" port or a job runs, and for five
// minutes after. Then the page closes itself: WebAssembly never gives memory back any other way.
const IDLE = 5 * 60_000;
let users = 0, idle;
const use = n => {
  users += n;
  clearTimeout(idle);
  if (!users) idle = setTimeout(() => window.close(), IDLE);
};
// Closed on purpose, by us or with the browser, isn't dying. A crash doesn't get here.
addEventListener("pagehide", () => { if (!failed) localStorage.removeItem(DIED); });

// Only Instagram's video CDN: the manifest grants host access there so this page can fetch the file.
const CDN = /^https:\/\/[\w.-]+\.(cdninstagram\.com|fbcdn\.net)\//;

// Ports, not sendMessage, so progress can stream back before the result.
chrome.runtime.onConnect.addListener(port => {
  if (!["transcribe", "warm"].includes(port.name) || !port.sender?.tab) return;
  let gone = false; // the panel or its tab was closed: stop, rather than work for nobody
  use(1);
  port.onDisconnect.addListener(() => { gone = true; use(-1); });
  if (port.name === "warm") return;
  const send = m => { try { port.postMessage(m); } catch {} };
  port.onMessage.addListener(async ({ url }) => {
    if (!CDN.test(url)) return send({ error: "that isn't an Instagram video file" });
    try {
      send({ result: await transcribe(url, (status, progress) => send({ status, progress }), text => send({ partial: text }), () => gone) });
    } catch (e) {
      // The graphics card failed: close, and video.js opens this page again, which then uses TinyASR.
      if (failed) return window.close();
      send({ error: e.message });
      // A model that didn't load has to be loaded afresh. Later, so the error gets sent.
      if (!await engine?.catch(() => null)) setTimeout(() => window.close(), 500);
    }
  });
});

// Opened by sw.js ahead of time (nobody waits yet) or on CC, while video.js still looks for captions.
if (location.hash !== "#idle") {
  use(1); // a download isn't idle time
  load().catch(() => { if (!watchers.size) window.close(); }) // else the job waiting for it reports it
    .finally(() => use(-1));
}
