import { snapshot, liveUid, writeCookie, removeCookie } from "./cookies.js";
import { DEFAULT_IDENTITY } from "./identity.js";
import { getState, setState } from "./store.js";
import { fetchUsername } from "./username.js";

const HOME = "https://www.instagram.com/";
const COLORS = ["#d62976", "#4f5bd5", "#fa7e1e", "#1b9e77", "#7b3fbf", "#0a7ea4"];

// id === null signs out locally: identity cookies are dropped but the session stays
// valid server-side (unlike IG's own Log out), so a second account can be logged in.
export async function switchTo(id) {
  const { accounts, forgot, identityNames, settings } = await getState();
  if (id !== null && !accounts[id]) return;
  // Defaults too: identityNames comes from comparing two accounts, and a third may differ in others.
  const identity = new Set([...DEFAULT_IDENTITY, ...(identityNames ?? [])]);

  // Freshness: IG rotates tokens mid-session, so save the outgoing jar now, under whichever account
  // is really logged in. One that was never saved is added, or the switch would throw its login away.
  const live = await snapshot();
  const uid = liveUid(live);
  if (uid && (accounts[uid] || uid !== forgot)) accounts[uid] = { label: uid, ...accounts[uid], jar: live, dead: false };

  if (settings.clearStorage) {
    // Never cookies: true here — it works at registrable-domain granularity and would wipe device cookies.
    await chrome.browsingData.remove(
      { origins: ["https://www.instagram.com"] },
      { localStorage: true, indexedDB: true, cacheStorage: true, serviceWorkers: true },
    );
  }
  for (const c of live) if (identity.has(c.name)) await removeCookie(c);
  if (id !== null) {
    for (const c of accounts[id].jar) if (identity.has(c.name)) await writeCookie(c);
    // Looked up once, with the new cookies already live. Labels can be renamed, so not those.
    accounts[id].username ??= await fetchUsername();
    if (accounts[id].label === id) accounts[id].label = accounts[id].username ?? id; // saved by a switch, never named
  }

  await setState({ accounts, active: id });
  await refreshBadge();

  // Every IG tab, not just the active one: a stale background tab would act as the new account under the old UI.
  // ponytail: cached username goes stale if renamed on IG; drop it from the account to re-fetch.
  const u = accounts[id]?.username;
  const url = u ? `${HOME}${u}/saved/all-posts/` : HOME;
  const tabs = await chrome.tabs.query({ url: "*://*.instagram.com/*" });
  // Incognito tabs have their own cookies, which a switch doesn't touch.
  for (const t of tabs) if (!t.incognito) settings.goHome ? chrome.tabs.update(t.id, { url }) : chrome.tabs.reload(t.id);
}

// Where the shortcut goes: the first live account after the active one, wrapping round.
// The popup marks it "next".
export function nextId(accounts, active) {
  const ids = Object.keys(accounts);
  const i = ids.indexOf(active);
  return [...ids.slice(i + 1), ...ids.slice(0, i + 1)].find(id => id !== active && !accounts[id].dead);
}

export async function toggle() {
  const { accounts, active } = await getState();
  const next = nextId(accounts, active);
  if (next) return switchTo(next);
}

// Debounced from cookies.onChanged. Keeps the logged-in account's jar fresh, follows
// logins done through IG's own UI, and flags the active slot when its session dies.
export async function syncLive() {
  const { accounts, active } = await getState();
  const live = await snapshot();
  const uid = liveUid(live);
  if (uid && accounts[uid]) {
    accounts[uid] = { ...accounts[uid], jar: live, dead: false };
    await setState({ accounts, active: uid });
  } else if (!uid && accounts[active] && !accounts[active].dead) {
    accounts[active].dead = true;
    await setState({ accounts });
  } else if (uid && active) {
    await setState({ active: null }); // logged in to an account that isn't saved
  } else return;
  await refreshBadge();
}

export const initials = label => {
  const words = label.trim().split(/\s+/).map(w => [...w]); // spread, so an emoji isn't cut in half
  return (words.length > 1 ? words.map(w => w[0]) : words[0]).slice(0, 2).join("").toUpperCase();
};

// Same color on the badge and the popup avatar, so they read as one thing.
export const accountColor = id => COLORS[[...id].reduce((h, ch) => h + ch.charCodeAt(0), 0) % COLORS.length];

export async function refreshBadge() {
  const { accounts, active } = await getState();
  const a = accounts[active];
  await chrome.action.setBadgeText({ text: a ? (a.dead ? "!" : initials(a.label)) : "" });
  if (!a) return;
  await chrome.action.setBadgeBackgroundColor({ color: a.dead ? "#cc0000" : accountColor(active) });
}
