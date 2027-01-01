// node check.mjs — covers the cookie round-trip traps, the identity diff and long-audio transcription.
import assert from "node:assert/strict";

globalThis.chrome = { cookies: { set: d => d } };
const { writeCookie, liveUid } = await import("./src/cookies.js");
const { diffJars, autoIdentity } = await import("./src/identity.js");

const base = { domain: ".instagram.com", path: "/", secure: true, httpOnly: true,
               sameSite: "no_restriction", hostOnly: false, session: false, expirationDate: 2e9 };

let d = writeCookie({ ...base, name: "sessionid", value: "x" });
assert.equal(d.url, "https://instagram.com/");
assert.equal(d.domain, ".instagram.com");
assert.equal(d.expirationDate, 2e9);

d = writeCookie({ ...base, name: "h", value: "x", domain: "www.instagram.com", hostOnly: true, session: true });
assert.equal(d.url, "https://www.instagram.com/");
assert.ok(!("domain" in d), "hostOnly must omit domain");
assert.ok(!("expirationDate" in d), "session must omit expiry");

assert.ok(!("sameSite" in writeCookie({ ...base, name: "u", value: "", sameSite: "unspecified" })));
assert.equal(writeCookie({ ...base, name: "n", value: "", secure: false }).sameSite, "lax");
assert.ok(!("partitionKey" in writeCookie({ ...base, name: "p", value: "" })));

const c = (name, value) => ({ ...base, name, value });
const a = [c("mid", "M"), c("sessionid", "A1"), c("ds_user_id", "1"), c("onlyA", "z")];
const b = [c("mid", "M"), c("sessionid", "B1"), c("ds_user_id", "2")];
assert.deepEqual(diffJars(a, b).sort(), ["ds_user_id", "onlyA", "sessionid"]);

assert.equal(liveUid(a), "1");
assert.equal(liveUid([c("sessionid", ""), c("ds_user_id", "1")]), undefined, "empty sessionid = logged out");

const accts = { "1": { jar: a, dead: false }, "2": { jar: b, dead: false } };
assert.deepEqual(autoIdentity(accts, "2").sort(), ["ds_user_id", "onlyA", "sessionid"]);
assert.equal(autoIdentity({ ...accts, "2": { jar: b, dead: true } }, "1"), null, "dead partner is skipped");
assert.equal(autoIdentity({ "1": { jar: a }, "3": { jar: a } }, "1"), null, "no sessionid diff = rejected");

const { nextId, initials, switchTo, syncLive } = await import("./src/switch.js");
assert.equal(initials("a😀b"), "A😀", "emoji stay whole");
assert.equal(initials("jane doe"), "JD");
const ring = { a: {}, b: { dead: true }, c: {} };
assert.equal(nextId(ring, "a"), "c", "skips a dead account");
assert.equal(nextId(ring, "c"), "a", "wraps round");
assert.equal(nextId({ a: {} }, "a"), undefined, "no other live account");

// Switching, against an in-memory browser.
let live, state;
const login = uid => [c("mid", "M"), c("sessionid", `${uid}%3Atok`), c("ds_user_id", uid)];
const saved = uid => ({ label: `n${uid}`, username: `n${uid}`, jar: login(uid), dead: false });
Object.assign(chrome, {
  cookies: {
    getAll: async () => structuredClone(live),
    set: async d => { live = [...live.filter(x => x.name !== d.name), { ...base, name: d.name, value: d.value }]; },
    remove: async d => { live = live.filter(x => x.name !== d.name); },
  },
  storage: { local: { get: async d => structuredClone({ ...d, ...state }), set: async p => Object.assign(state, structuredClone(p)) } },
  tabs: { query: async () => [] },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
});
const session = () => live.find(x => x.name === "sessionid")?.value;

live = login("1"); state = { accounts: { 1: saved("1"), 2: saved("2") }, active: "1" };
await switchTo("2");
assert.equal(session(), "2%3Atok");
live.find(x => x.name === "ds_user_id").value = "1"; // a late response to an old tab of account 1
await syncLive();
assert.equal(state.active, "2", "sessionid decides who is logged in");
assert.equal(state.accounts[1].jar.find(x => x.name === "sessionid").value, "1%3Atok", "account 1 keeps its own login");

live = login("3"); state = { accounts: { 1: saved("1") }, active: "1" };
await syncLive();
assert.equal(state.active, null, "an unsaved login isn't shown as the old account");
await switchTo("1");
assert.equal(liveUid(state.accounts[3].jar), "3", "a switch saves the login it replaces");

live = login("3"); state = { accounts: { 1: saved("1") }, active: null, forgot: "3" };
await switchTo("1");
assert.ok(!state.accounts[3], "a deleted account stays deleted");

// A switch cut short keeps the login it was replacing.
live = login("3"); state = { accounts: { 1: saved("1") }, active: "1" };
const { set } = chrome.cookies;
chrome.cookies.set = async () => { throw new Error("no"); };
await assert.rejects(switchTo("1"));
chrome.cookies.set = set;
assert.equal(liveUid(state.accounts[3].jar), "3", "an interrupted switch loses nothing");

live = login("3"); state = { accounts: { 1: saved("1") }, active: null, forgot: "3" };
await switchTo("1");
live = login("3");
await switchTo("1");
assert.ok(state.accounts[3], "deleting an account doesn't stop a later login to it from being saved");

const wiped = [c("mid", "NEW"), c("datr", "x"), ...b.slice(1)];
assert.ok(!diffJars(a, wiped).some(n => ["mid", "datr"].includes(n)), "device cookies are never swapped");
state = { accounts: { 1: saved("1"), 2: saved("2") }, active: "1", identityNames: ["mid", "sessionid", "ds_user_id"] };
live = [c("mid", "HERE"), ...login("1").slice(1)];
await switchTo("2");
assert.equal(live.find(x => x.name === "mid").value, "HERE", "not even when an older version stored them");

// First switch to an account whose username isn't known yet.
const HOME = "https://www.instagram.com/", sent = [];
state = { accounts: { 1: saved("1"), 2: { ...saved("2"), username: undefined, label: "2" } }, active: "1" };
live = login("1");
chrome.tabs = { query: async ({ url }) => url === HOME ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }], update: (id, { url }) => sent.push([id, url]) };
globalThis.fetch = async () => ({ ok: true, json: async () => ({ form_data: { username: "two" } }) });
await switchTo("2");
assert.deepEqual(sent, [[1, HOME], [2, HOME], [1, `${HOME}two/saved/all-posts/`]], "tabs leave the old account first, and only idle ones move again");
assert.equal(state.accounts[2].label, "two");

// Transcription of long audio, with a stand-in for the model.
const { RATE, looping, guide, transcribeAll } = await import("./src/whisper.js");
assert.equal(looping([5, 6, 7, 8, 9, 10]), 0);
assert.equal(looping([1, 9, 9, 9, 9]), 0, "no no no no is speech");
assert.ok(looping([1, ...Array(10).fill([7, 8]).flat()]), "a repeated phrase is a loop");

const noise = s => new Float32Array(s * RATE).fill(0.1);
const passes = [];
// answer(start second, length, pass number) -> what the model hears in that window
const listen = async (audio, answer) => {
  passes.length = 0;
  let at = 0;
  const decode = async win => {
    at = win.byteOffset / 4 / RATE;
    passes.push([Math.round(at), Math.round(win.length / RATE)]);
    return { lang: 1, sure: 1, noSpeech: 0, logp: -0.2, loop: 0, full: false, ...answer(at, win.length / RATE, passes.length) };
  };
  return (await transcribeAll(audio, decode)).sentences.map(s => s.ids[0]);
};
const words = (id, n = 30) => Array(n).fill(id);
const every5 = (at, len) => ({ sentences: Array.from({ length: Math.floor(len / 5) }, (_, i) => ({ ids: words(at + i * 5), end: (i + 1) * 5 })) });

assert.deepEqual(await listen(noise(200), every5), Array.from({ length: 40 }, (_, i) => i * 5), "200 s: every sentence once, in order");
await listen(noise(60), (at, len) => at === 0 ? { sentences: [{ ids: words(1), end: 12 }] } : every5(at, len));
assert.deepEqual(passes[1], [12, 30], "goes on from where the model stopped");
await listen(noise(60), (at, len) => at === 0 && len === 30 ? { sentences: [{ ids: words(1, 9), end: 30 }] } : every5(at, len));
assert.deepEqual(passes[1], [0, 15], "a few words over 30 s: looks closer");
await listen(noise(60), (at, len) => at === 0 && len === 30 ? { loop: 9, sentences: [{ ids: words(1), end: 8 }, { ids: words(2), end: null }] } : every5(at, len));
assert.deepEqual(passes[1], [8, 30], "a loop costs only itself");
await listen(noise(60), (at, len) => at === 0 && len > 10 ? { sentences: [{ ids: words(1, 2), end: 0.8 }] } : every5(at, len));
assert.deepEqual(passes[1], [0, 15], "one word, then nothing: looks closer");
await listen(noise(60), (at, len) => at === 0 && len === 30 ? { sentences: [{ ids: words(1, 3), end: null }] } : every5(at, len));
assert.deepEqual(passes[1], [0, 15], "three words without an end don't cover 30 s");
await listen(noise(60), (at, len) => at === 0 ? len === 30 ? { sentences: [] } : { loop: 9, sentences: [{ ids: words(1), end: 28 }, { ids: words(2), end: null }] } : every5(at, len));
assert.deepEqual(passes[2], [15, 30], "a timestamp past the piece doesn't skip audio");
const forced = [];
await transcribeAll(noise(60), async (win, lang) => { forced.push(lang); return { lang: 2, sure: 1, noSpeech: 0.9, logp: -2, sentences: [{ ids: words(1), end: 30 }] }; });
assert.deepEqual(forced, [undefined, undefined], "music it threw away doesn't set the language");
await listen(noise(90), () => ({ sentences: [] }));
assert.ok(passes.at(-1)[0] + passes.at(-1)[1] >= 90 && passes.length < 16, "music only: goes through it all and ends");
await listen(noise(40), () => ({ full: true, sentences: [{ ids: words(1), end: null }] }));
assert.ok(passes.length < 20, "a model that's always stuck still ends");
assert.deepEqual(await listen(new Float32Array(30 * RATE), every5), [], "silence isn't transcribed");

const G = { eos_token_id: 3, no_timestamps_token_id: 9, lang_to_id: { "<|en|>": 4, "<|ur|>": 5 }, task_to_id: { transcribe: 7 } };
const pick = (steer, ids, set) => {
  const d = new Float32Array(200).fill(-9);
  for (const [t, x] of Object.entries(set)) d[t] = x;
  steer.step([ids.map(BigInt)], [{ data: d }]);
  return d.indexOf(Math.max(...d));
};
const steer = guide(G);
assert.equal(pick(steer, [6], { 0: 9, 5: 3, 4: 1 }), 5, "picks a language, not a word");
assert.equal(pick(steer, [6, 5], { 0: 9 }), 7);
assert.equal(pick(steer, [6, 5, 7], { 0: 9, 90: 1 }), 90, "starts with a timestamp, wherever speech starts");
assert.equal(pick(steer, [6, 5, 7, 90, 1], { 50: 9, 1: 1 }), 1, "timestamps don't go back");
assert.deepEqual(steer.sentences([6, 5, 7, 10, 1, 2, 60, 60, 1, 3]), [{ ids: [1, 2], end: 1 }, { ids: [1], end: null }]);
assert.equal(pick(guide(G, 4, () => false), [6, 4, 7, 10, 1], { 1: 9 }), 3, "cancelling ends the pass");

const { gaps, packOf } = await import("./src/tiny.js");
assert.deepEqual(gaps([{ start: 1, end: 2 }, { start: 9, end: 10 }], noise(12)), [[2, 9]], "sound without words is read again");
assert.deepEqual(gaps([{ start: 0, end: 10 }], noise(20)), [[10, 20]], "at the end too");
assert.deepEqual(gaps([], new Float32Array(20 * RATE)), [], "silence isn't");
assert.deepEqual(["en", "ur", "hi", "ku-Sorani", "km", "ru", "xx"].map(packOf), ["en-es-it-pt", "hi-mr-ur", "hi-mr-ur", "ku", "km", "ru-uk", undefined]);

console.log("ok");
