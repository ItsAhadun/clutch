// node check.mjs — covers the cookie round-trip traps and the identity diff.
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

console.log("ok");
