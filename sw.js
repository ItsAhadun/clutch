import { IG_DOMAIN, snapshot, liveUid } from "./src/cookies.js";
import { getState, setState } from "./src/store.js";
import { switchTo, toggle, syncLive, refreshBadge } from "./src/switch.js";
import { autoIdentity } from "./src/identity.js";
import { fetchUsername } from "./src/username.js";

// Saved jars are live session tokens: keep storage.local out of reach of content scripts
// (it's exposed to them by default). intro.js goes through the "intro" message instead.
chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).catch(console.error);

// Every accounts/active read-modify-write runs through this queue, one at a time and in order, so
// the onChanged sync can never interleave with a switch half-way through.
let chain = Promise.resolve();
const locked = fn => {
  const run = chain.then(fn);
  chain = run.catch(() => {});
  return run;
};

// Labels the extension filled in itself, which a fetched username should replace.
const autoLabel = (id, label) => label === id || /^Account \d+$/.test(label);

const shortcutKeys = async () =>
  (await chrome.commands.getAll()).find(c => c.name === "toggle-account")?.shortcut ?? "";

let opened = 0; // when offscreen.js was last opened

// The only messages content scripts may send (intro card, feature menu, transcript); the rest is
// popup-only. The transcription itself goes over a port straight to offscreen.js.
const TAB_MESSAGES = ["intro", "shortcut", "transcriber", "warm"];

const handlers = {
  switch: ({ id }) => switchTo(id),
  addAccount: () => switchTo(null),

  async capture({ label }) {
    const jar = await snapshot();
    const uid = liveUid(jar);
    if (!uid) throw new Error("Log in on instagram.com first.");
    const { accounts } = await getState();
    const kept = accounts[uid] && !autoLabel(uid, accounts[uid].label) && accounts[uid].label;
    // Kept with the account, so the first switch to it needn't look it up.
    const username = await fetchUsername() ?? accounts[uid]?.username;
    label ||= kept || username || `Account ${Object.keys(accounts).length + (accounts[uid] ? 0 : 1)}`;
    accounts[uid] = { label, jar, dead: false, username };
    const identityNames = autoIdentity(accounts, uid);
    await setState({ accounts, active: uid, ...(identityNames && { identityNames }) });
    await refreshBadge();
  },

  // Retries the username lookup when the account it failed for is the one logged in now.
  async fixNames() {
    const { accounts } = await getState();
    const uid = liveUid(await snapshot());
    if (!accounts[uid] || !autoLabel(uid, accounts[uid].label)) return;
    const name = await fetchUsername();
    if (!name) return;
    accounts[uid].label = name;
    await setState({ accounts });
    await refreshBadge();
  },

  // One-time setup card: null once shown, else the shortcut to print on it.
  async intro() {
    const { introSeen } = await chrome.storage.local.get({ introSeen: false });
    if (introSeen) return null;
    await chrome.storage.local.set({ introSeen: true });
    return { keys: await shortcutKeys() };
  },

  shortcut: shortcutKeys,

  // Opens offscreen.js, which runs speech-to-text for Reels without captions. Runs inside locked(),
  // so two CC clicks can't both try to create it.
  // died: it closed itself during a job started at that time, and may not be quite gone yet. Not if
  // another tab's job already had it opened again.
  async transcriber({ died }) {
    await chrome.storage.local.set({ transcribed: true });
    if (died > opened) await chrome.offscreen.closeDocument().catch(() => {});
    await handlers.openTranscriber();
  },

  // The same ahead of time, for someone who has used CC before. False: not opened.
  async warm() {
    const { transcribed } = await chrome.storage.local.get({ transcribed: false });
    return transcribed && await handlers.openTranscriber(true);
  },

  // Whisper needs about 3 GB of memory, some of which Windows can make room for. If its page runs out and
  // crashes, Chrome stops the whole extension, account switching included, until it's reloaded. So TinyASR
  // when memory is short, and on a computer with 8 GB unless Whisper was picked and CC pressed. (Not
  // navigator.deviceMemory: Brave makes that up.)
  async openTranscriber(ahead) {
    if (await chrome.offscreen.hasDocument()) return true;
    const { model } = await chrome.storage.sync.get({ model: "auto" });
    const { capacity, availableCapacity } = await chrome.system.memory.getInfo();
    const picked = model === "accurate";
    const low = model !== "light" && (availableCapacity < 2.5e9 || capacity < 10e9 && (ahead || !picked));
    if (low && picked && ahead) return false; // there may be room by the time CC is pressed
    await chrome.offscreen.createDocument({ url: `offscreen.html?model=${low ? "light" : model}${low && picked ? "&low" : ""}`, reasons: ["WORKERS"],
      justification: "Transcribes Reels on this computer with a speech-to-text model." });
    opened = Date.now();
    return true;
  },

  async rename({ id, label }) {
    const { accounts } = await getState();
    if (!accounts[id] || !label) return;
    accounts[id].label = label;
    await setState({ accounts });
    await refreshBadge();
  },

  async delete({ id }) {
    const { accounts, active, forgot } = await getState();
    delete accounts[id];
    // Only while logged in to it. Otherwise a later login to the same account wouldn't be saved.
    const live = liveUid(await snapshot()) === id;
    await setState({ accounts, active: active === id ? null : active, forgot: live ? id : forgot });
    await refreshBadge();
  },
};

// Shortcut only fires on an Instagram tab. tab.url is only visible for hosts we have permission for.
const onInstagram = tab => !tab?.incognito && /^https?:\/\/([^/]+\.)?instagram\.com\//.test(tab?.url ?? "");

chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd === "toggle-account" && onInstagram(tab)) locked(toggle).catch(console.error);
});

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.tab && !TAB_MESSAGES.includes(msg.type)) return false;
  (async () => {
    try {
      respond({ ok: true, result: await locked(() => handlers[msg.type](msg)) });
    } catch (e) {
      respond({ ok: false, error: e.message });
    }
  })();
  return true;
});

// setTimeout, not chrome.alarms: alarms floor at 30s, and each cookie event keeps the worker
// alive far longer than this 2s debounce.
let timer;
chrome.cookies.onChanged.addListener(({ cookie }) => {
  if (!cookie.domain.endsWith(IG_DOMAIN)) return;
  clearTimeout(timer);
  timer = setTimeout(() => locked(syncLive).catch(console.error), 2000);
});

// Another speech model picked in the popup: the next CC opens the page again, with that one. A
// transcription that's running starts over with it.
chrome.storage.onChanged.addListener((c, area) => {
  if (area === "sync" && c.model) locked(() => chrome.offscreen.closeDocument().catch(() => {})); // not open
});

// Badge text doesn't survive a browser restart.
chrome.runtime.onStartup.addListener(refreshBadge);
chrome.runtime.onInstalled.addListener(refreshBadge);

// Manifest content scripts only reach pages loaded after install, so already-open IG tabs get them here.
chrome.runtime.onInstalled.addListener(async () => {
  chrome.storage.local.remove("limit"); // the usage limit's clock, left over from 1.1.0
  // Read from the manifest, so a script added there can't be forgotten here.
  const scripts = chrome.runtime.getManifest().content_scripts;
  for (const t of await chrome.tabs.query({ url: "https://www.instagram.com/*" }))
    for (const { js, world } of scripts)
      chrome.scripting.executeScript({ target: { tabId: t.id }, files: js, world }).catch(() => {});
});
