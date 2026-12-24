/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

// AequeraTabUnload: what the two tab unloaders share (parked tabs of inactive
// workspaces, workspaces/aequera-workspaces.js; tabs not selected for a while,
// memory/aequera-memory.js): which tabs may never be unloaded, the discard
// itself, and the reading of their delay prefs. Which tabs are candidates, and
// when, is each unloader's own. Loaded into each browser window by
// aequera-main.js, before both.

var AequeraTabUnload = (() => {
  // Firefox's own floor for memory-pressure tab unloading: being away at
  // least this long is what makes a reload acceptable.
  const DEFAULT_MS = 10 * 60 * 1000;

  return {
    /** The delay in pref `name` (ms); 0 turns the unloader off. A value that
     * is no delay (negative, not a number) recovers to the default. */
    delay(name) {
      const ms = Services.prefs.getIntPref(name, DEFAULT_MS);
      return ms >= 0 ? ms : DEFAULT_MS;
    },

    /**
     * Whether nothing forbids unloading `tab`. Anything a user is watching,
     * listening to, or sharing, or that a page or extension asked to keep
     * loaded, stays live, and so do private tabs: the same protections as
     * Firefox's own TabUnloader.
     */
    canUnload(tab) {
      if (
        tab.closing ||
        tab.selected ||
        tab.pinned ||
        tab.undiscardable ||
        tab.soundPlaying ||
        tab.pictureinpicture ||
        // Already unloaded.
        tab.hasAttribute("pending")
      ) {
        return false;
      }
      const browser = tab.linkedBrowser;
      if (!browser?.isConnected || !browser.isRemoteBrowser || browser._sharingState?.webRTC?.sharing) {
        return false;
      }
      try {
        if (browser.browsingContext?.currentWindowGlobal?.hasActivePeerConnections()) {
          return false;
        }
      } catch {
        // A browser going away: nothing to discard.
        return false;
      }
      return !PrivateBrowsingUtils.isBrowserPrivate(browser);
    },

    /**
     * Discard `tab`, its session state flushed first so that selecting it
     * restores the page. Flushing is async: `stillWanted` is asked again after
     * it, as the tab may have been selected, closed, or started playing media.
     * No force: a page that asks before being left stays.
     *
     * @param {MozTabbrowserTab} tab
     * @param {() => boolean} stillWanted
     * @returns {Promise<"discarded" | "unwanted" | "failed">}
     */
    async discard(tab, stillWanted) {
      try {
        await gBrowser.prepareDiscardBrowser(tab);
      } catch {
        return "failed";
      }
      if (!stillWanted()) {
        return "unwanted";
      }
      try {
        return gBrowser.discardBrowser(tab) ? "discarded" : "failed";
      } catch (error) {
        console.error("aequera: discarding a tab failed", error);
        return "failed";
      }
    },
  };
})();
