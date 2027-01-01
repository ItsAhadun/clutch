// Whisper over audio of any length, the way OpenAI's own transcribe() does it: decode up to 30 s, see from
// the timestamps how far the model got, continue from there. transformers.js's own long-audio mode cuts
// overlapping chunks and joins them on any two matching words, which deleted most of some Reels.
// No imports, so check.mjs can run it with a fake model.
export const RATE = 16000;
const WINDOW = 30, SHORTEST = 8; // seconds per pass, and what's too short to split again
export const MAX_TOKENS = 440; // Whisper's decoder holds 448, the prefix included

// How many tokens at the end only repeat what's before them ("and the North and the North and…"), once
// that's gone on longer than speech does. 0 if it isn't looping.
export function looping(ids) {
  for (let n = 1; n <= 30; n++) {
    const extra = n * (n < 4 ? 7 : 3); // short ones ("no no no no") are real more often
    let i = 1;
    while (i <= extra && ids.length >= extra + n && ids.at(-i) === ids.at(-i - n)) i++;
    if (i > extra) return extra;
  }
  return 0;
}

// Steers one pass, token by token, as a transformers.js logits processor. It starts from the
// start-of-transcript token alone, so the first step also tells the language and whether there's speech.
// onToken(tokens so far) can return false to stop.
// g: the model's generation_config. lang: a language token to use, or undefined to pick one.
export function guide(g, lang, onToken = () => {}) {
  const eot = [g.eos_token_id].flat()[0], stamp0 = g.no_timestamps_token_id + 1;
  const langs = Object.values(g.lang_to_id);
  const out = { lang, sure: 1, noSpeech: 0, loop: 0, logp: 0 };
  let sum = 0;
  const force = (d, t) => { d.fill(-Infinity); d[t] = 0; };
  out.step = (batch, logits) => {
    const ids = batch[0], d = logits[0].data, n = ids.length;
    if (n === 1) {
      const top = d.reduce((a, b) => Math.max(a, b)), p = t => Math.exp(d[t] - top);
      let all = 0;
      for (let t = 0; t < d.length; t++) all += p(t);
      out.noSpeech = p(stamp0 - 2) / all;
      if (out.lang == null) {
        out.lang = langs.reduce((a, b) => d[b] > d[a] ? b : a);
        out.sure = p(out.lang) / langs.reduce((s, t) => s + p(t), 0);
      }
      force(d, out.lang);
      return logits;
    }
    if (n === 2) { force(d, g.task_to_id.transcribe); return logits; }

    const seq = ids.slice(3).map(Number);
    if (onToken(seq) === false || (out.loop = looping(seq))) { force(d, eot); return logits; }
    for (const t of g.suppress_tokens ?? []) d[t] = -Infinity;
    // Whisper's timestamp rules: start with one, then they come in pairs around each sentence and never go
    // back. OpenAI also makes the first one fall within a second; on a Reel that opens with music that
    // threw the first 30 s away.
    d.fill(-Infinity, eot + 1, stamp0);
    const isStamp = t => t >= stamp0, last = isStamp(seq.at(-1)), paired = seq.length < 2 || isStamp(seq.at(-2));
    if (!seq.length) d.fill(-Infinity, 0, stamp0);
    else if (last && paired) d.fill(-Infinity, stamp0);
    else if (last) d.fill(-Infinity, 0, eot);
    const prev = seq.findLast(isStamp);
    if (prev != null) d.fill(-Infinity, stamp0, last && !paired ? prev : prev + 1);
    // A timestamp, if all of them together are likelier than any one word.
    let text = -Infinity, stamp = -Infinity;
    for (let t = 0; t <= eot; t++) if (d[t] > text) text = d[t];
    for (let t = stamp0; t < d.length; t++) if (d[t] > stamp) stamp = d[t];
    const top = Math.max(text, stamp);
    let pText = 0, pStamp = 0;
    for (let t = 0; t <= eot; t++) pText += Math.exp(d[t] - top);
    for (let t = stamp0; t < d.length; t++) pStamp += Math.exp(d[t] - top);
    const useStamp = pStamp > Math.exp(text - top);
    if (useStamp) d.fill(-Infinity, 0, stamp0);
    sum += (useStamp ? stamp : text) - top - Math.log(pText + pStamp);
    out.logp = sum / (seq.length + 1);
    return logits;
  };
  // Splits what was decoded into sentences: { ids, end } with end in seconds, or null if it never closed.
  out.sentences = all => {
    const ids = all.slice(3).map(Number).filter(t => t !== eot);
    if (out.loop) ids.length -= out.loop;
    const list = [];
    let cur = [];
    for (const t of ids) {
      if (t < stamp0) cur.push(t);
      else if (cur.length) { list.push({ ids: cur, end: (t - stamp0) * 0.02 }); cur = []; }
    }
    if (cur.length) list.push({ ids: cur, end: null });
    return list;
  };
  return out;
}

// Nothing heard, or a few words stretched over a long time: often music that hid the speech after it.
const sparse = (list, length) => !list.length || list.some((s, i) => {
  const time = (s.end ?? length) - (list[i - 1]?.end ?? 0);
  return time > 10 && s.ids.length < time;
});

const loud = (audio, from, to) => {
  let s = 0;
  for (let i = from; i < to; i++) s += audio[i] * audio[i];
  return s / (to - from) > 1e-6; // -60 dB: anything but silence
};

// decode(samples, lang) -> { sentences, lang, sure, noSpeech, logp, loop, full }. Every second of audio is
// either covered by a sentence, decoded as having no speech, or silent.
export async function transcribeAll(audio, decode, onSentences = () => {}) {
  const found = [], step = RATE / 10;
  let seek = 0, span = WINDOW, lang, guess;
  while (true) {
    while (seek + step <= audio.length && !loud(audio, seek, seek + step)) seek += step; // it makes up text for silence
    if (audio.length - seek < RATE / 4) break;
    const win = audio.subarray(seek, seek + span * RATE), length = win.length / RATE;
    const r = await decode(win, lang);
    const next = s => { seek += Math.round(s * RATE); };
    // It hears 30 s, padded with silence, so its timestamps can lie past the end of a shorter piece.
    const list = r.sentences.map(s => s.end > length ? { ...s, end: length } : s), closed = list.filter(s => s.end != null);
    const reached = closed.at(-1)?.end ?? 0;
    const had = found.length;
    let after = WINDOW;

    if (span === WINDOW && length > SHORTEST && sparse(list, length)) { span = length / 2; continue; } // a closer look, once

    if (r.loop || r.full || (reached && reached < 1 && length - reached > 1)) {
      // It got stuck, ran out of room or gave up after a word. Keep the sentences before that and go on from there; the last one
      // is where it went wrong. With none, the same audio in shorter pieces.
      const good = closed.slice(0, closed.length - (list.at(-1)?.end == null ? 0 : 1));
      if (good.length && good.at(-1).end >= 1) { found.push(...good); next(good.at(-1).end); }
      else if (length > SHORTEST) { span = length / 2; continue; }
      else { found.push(...list); next(length); after = span; } // stay short until a pass goes well
    } else if (!list.length || (r.noSpeech > 0.6 && r.logp < -1)) next(length); // music or noise
    else if (list.at(-1).end == null && closed.length && win.length < audio.length - seek) {
      found.push(...closed); next(reached); // the window's end cut the last sentence off
    } else {
      found.push(...list);
      // Stopped early: go on from there, the rest may be speech.
      next(list.at(-1).end != null && length - reached > 1 ? reached : length);
    }
    span = after;
    guess ??= r.lang;
    if (found.length > had && r.sure > 0.5) lang ??= r.lang; // not from a musical intro
    onSentences(found, seek / audio.length);
  }
  return { sentences: found, lang: lang ?? guess };
}
