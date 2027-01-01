export const IG_DOMAIN = "instagram.com";

export function urlFor(c) {
  const host = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
  return `${c.secure ? "https" : "http"}://${host}${c.path}`;
}

const sessionUid = jar => /^\d+(?=%3A|:)/.exec(jar.find(c => c.name === "sessionid")?.value ?? "")?.[0];

export async function snapshot() {
  const cookies = await chrome.cookies.getAll({ domain: IG_DOMAIN });
  const jar = cookies.map(({ name, value, domain, path, secure, httpOnly, sameSite,
                        hostOnly, session, expirationDate, partitionKey }) =>
    ({ name, value, domain, path, secure, httpOnly, sameSite,
       hostOnly, session, expirationDate, partitionKey }));
  // A late response to a tab of the previous account can put its ds_user_id back after a switch, which
  // would file this session under the wrong account. sessionid ("<uid>%3A…") starts with the real one.
  const uid = sessionUid(jar);
  const ds = jar.find(c => c.name === "ds_user_id");
  if (uid && ds) ds.value = uid;
  return jar;
}

// ds_user_id of the logged-in account, or undefined when the jar holds no live session.
export function liveUid(jar) {
  if (!jar.some(c => c.name === "sessionid" && c.value)) return;
  return jar.find(c => c.name === "ds_user_id")?.value ?? sessionUid(jar);
}

// hostOnly / session / storeId are read-only on Cookie and can't be passed to set();
// they are expressed by omitting domain / expirationDate.
export function writeCookie(c) {
  const d = {
    url: urlFor(c),                 // required; must agree with domain/path/secure
    name: c.name, value: c.value, path: c.path,
    secure: c.secure, httpOnly: c.httpOnly,
  };
  if (c.sameSite !== "unspecified") d.sameSite = c.sameSite;
  if (!c.hostOnly) d.domain = c.domain;                        // hostOnly ⇔ omit domain
  if (!c.session) d.expirationDate = c.expirationDate;         // session ⇔ omit expiry
  if (c.partitionKey) d.partitionKey = c.partitionKey;         // Chrome 119+, must round-trip
  if (d.sameSite === "no_restriction" && !d.secure) d.sameSite = "lax"; // invalid combo
  return chrome.cookies.set(d);
}

export function removeCookie(c) {
  const d = { url: urlFor(c), name: c.name };
  if (c.partitionKey) d.partitionKey = c.partitionKey;
  return chrome.cookies.remove(d);
}
