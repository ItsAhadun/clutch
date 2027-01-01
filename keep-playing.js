// Keeps Reels playing in a background tab: Instagram pauses them when the page reports itself hidden.
// Runs in the page's MAIN world at document_start so these overrides are what Instagram's code sees.
// video.js sets data-ifs-background on <html> while the setting is on (this world can't read storage).
(() => {
  const on = () => document.documentElement?.hasAttribute("data-ifs-background");
  const reallyHidden = Object.getOwnPropertyDescriptor(Document.prototype, "hidden").get; // before the override below
  for (const [prop, value] of [["hidden", false], ["visibilityState", "visible"],
                               ["webkitHidden", false], ["webkitVisibilityState", "visible"]]) {
    const d = Object.getOwnPropertyDescriptor(Document.prototype, prop);
    if (d?.get) Object.defineProperty(Document.prototype, prop, { ...d, get() { return on() ? value : d.get.call(this); } });
  }
  // Registered before Instagram's own listeners, so it can swallow the event first. Only when the tab
  // goes hidden: a page opened in a background tab saw that before the setting was in, and has to
  // hear that it's visible now.
  for (const t of ["visibilitychange", "webkitvisibilitychange"])
    addEventListener(t, e => {
      if (!on() || !reallyHidden.call(document)) return;
      e.stopImmediatePropagation();
      document.dispatchEvent(new Event("clutch:hidden")); // video.js can't hear it either, and unloads the speech model on it
    }, true);
})();
